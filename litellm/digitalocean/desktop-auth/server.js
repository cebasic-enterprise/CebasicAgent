'use strict';

/**
 * desktop-auth: login de CeBasic para CeBasic Agent Desktop.
 *
 * La app de escritorio no guarda contraseñas ni secretos de OIDC. El flujo:
 *
 *   1. La app abre  GET /desktop/login?challenge=…&device=…  en una ventana propia.
 *      `challenge` = base64url(sha256(verifier)); el verifier se queda en la app.
 *   2. Este servicio redirige al login OIDC de CeBasic (cliente confidencial + PKCE).
 *   3. En /desktop/callback canjea el code, lee userinfo y crea (o rota) la llave
 *      virtual de LiteLLM del usuario para ese equipo.
 *   4. Redirige a http://127.0.0.1/cebasic-desktop/done?code=…  La app intercepta
 *      esa URL (nunca se carga) y canjea el code con POST /desktop/exchange + verifier.
 *
 * La llave solo viaja en la respuesta del exchange (cuerpo HTTPS), nunca en una URL.
 * Sin dependencias: Node 22 (fetch, crypto).
 */

const http = require('node:http');
const crypto = require('node:crypto');

const env = (name, def) => {
  const v = String(process.env[name] ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!v && def === undefined) throw new Error(`desktop-auth: falta la variable ${name}`);
  return v || def;
};

const CFG = {
  port: Number(env('PORT', '3100')),
  publicBase: env('DESKTOP_AUTH_PUBLIC_URL').replace(/\/+$/, ''), // https://login…/desktop
  issuer: env('OIDC_ISSUER').replace(/\/+$/, ''),
  clientId: env('OIDC_CLIENT_ID'),
  clientSecret: env('OIDC_CLIENT_SECRET'),
  litellmAdmin: env('LITELLM_ADMIN_URL', 'http://litellm:4000'),
  litellmPublic: env('LITELLM_PUBLIC_URL'),
  masterKey: env('LITELLM_MASTER_KEY'),
  maxBudget: Number(env('DESKTOP_KEY_MAX_BUDGET', '20')),
  budgetDuration: env('DESKTOP_KEY_BUDGET_DURATION', '30d'),
  doneUrl: 'http://127.0.0.1/cebasic-desktop/done',
};
const CALLBACK = `${CFG.publicBase}/callback`;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const rand = (n = 32) => b64url(crypto.randomBytes(n));
const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

// ---------- Estado en memoria (un solo proceso; vida corta) ----------

const pending = new Map(); // state -> { challenge, device, deviceName, verifier, nonce, exp }
const codes = new Map(); // code -> { challenge, key, username, name, exp }
setInterval(() => {
  const now = Date.now();
  for (const m of [pending, codes]) for (const [k, v] of m) if (v.exp < now) m.delete(k);
}, 30_000).unref();

// Límite simple por IP para /login y /exchange.
const hits = new Map();
function rateLimited(ip, limit = 30, windowMs = 10 * 60_000) {
  const now = Date.now();
  const h = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  h.push(now);
  hits.set(ip, h);
  return h.length > limit;
}

// ---------- OIDC ----------

let discovery = null;
async function oidc() {
  if (!discovery) {
    const r = await fetch(`${CFG.issuer}/.well-known/openid-configuration`);
    if (!r.ok) throw new Error(`discovery ${r.status}`);
    discovery = await r.json();
  }
  return discovery;
}

// ---------- LiteLLM ----------

async function litellm(path, body) {
  const r = await fetch(`${CFG.litellmAdmin}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${CFG.masterKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`litellm ${path} ${r.status}`);
  return data;
}

/** Crea la llave del usuario para este equipo; si ya había una, la reemplaza. */
async function issueKey({ username, name, device, deviceName }) {
  const alias = `desktop-${username}-${device}`;
  // Rota: borra la llave anterior de este usuario en este equipo (si no hay, LiteLLM responde error y se ignora).
  const replaced = await litellm('/key/delete', { key_aliases: [alias] }).then(
    () => true,
    () => false
  );
  const created = await litellm('/key/generate', {
    key_alias: alias,
    user_id: username,
    max_budget: CFG.maxBudget,
    budget_duration: CFG.budgetDuration,
    metadata: { client: 'cebasic-agent-desktop', device, device_name: deviceName, name },
    // `models` vacío => toma default_key_generate_params.models de la config de LiteLLM.
  });
  log('llave emitida', { username, alias, replaced });
  return created.key;
}

// ---------- HTTP ----------

function send(res, status, body, headers = {}) {
  const isJson = typeof body === 'object';
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json' : 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
const redirect = (res, url) => send(res, 302, '', { Location: url });
const done = (res, params) => redirect(res, `${CFG.doneUrl}?${new URLSearchParams(params)}`);

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 4096) reject(new Error('body demasiado grande'));
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch (e) {
        reject(e);
      }
    });
  });
}

const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const B64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const DEVICE = /^[A-Za-z0-9_-]{8,64}$/;

async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const path = url.pathname.replace(/\/+$/, '');

  if (path === '/desktop/health') return send(res, 200, { ok: true });

  if (req.method === 'GET' && path === '/desktop/login') {
    if (rateLimited(clientIp(req))) return send(res, 429, 'Demasiados intentos. Espera unos minutos.');
    const challenge = url.searchParams.get('challenge') || '';
    const device = url.searchParams.get('device') || '';
    const deviceName = (url.searchParams.get('device_name') || '').slice(0, 80);
    if (!B64URL_43.test(challenge) || !DEVICE.test(device)) return send(res, 400, 'Solicitud inválida.');
    const d = await oidc();
    const state = rand();
    const nonce = rand();
    const verifier = rand(48);
    pending.set(state, { challenge, device, deviceName, verifier, nonce, exp: Date.now() + 10 * 60_000 });
    const auth = new URL(d.authorization_endpoint);
    auth.search = new URLSearchParams({
      response_type: 'code',
      client_id: CFG.clientId,
      redirect_uri: CALLBACK,
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: b64url(sha256(verifier)),
      code_challenge_method: 'S256',
    }).toString();
    return redirect(res, auth.toString());
  }

  if (req.method === 'GET' && path === '/desktop/callback') {
    const state = url.searchParams.get('state') || '';
    const p = pending.get(state);
    pending.delete(state);
    if (!p) return done(res, { error: 'expired' });
    if (url.searchParams.get('error')) return done(res, { error: 'denied' });
    const d = await oidc();
    const tr = await fetch(d.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: url.searchParams.get('code') || '',
        redirect_uri: CALLBACK,
        client_id: CFG.clientId,
        client_secret: CFG.clientSecret,
        code_verifier: p.verifier,
      }),
    });
    if (!tr.ok) {
      log('token falló', { status: tr.status });
      return done(res, { error: 'token' });
    }
    const tokens = await tr.json();
    const ur = await fetch(d.userinfo_endpoint, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    if (!ur.ok) return done(res, { error: 'userinfo' });
    const info = await ur.json();
    const username = String(info.sub || '').toLowerCase();
    if (!/^[a-z0-9._-]{1,64}$/.test(username)) return done(res, { error: 'user' });
    const name = String(info.name || info.preferred_username || username).slice(0, 120);
    const key = await issueKey({ username, name, device: p.device, deviceName: p.deviceName });
    const code = rand();
    codes.set(code, { challenge: p.challenge, key, username, name, exp: Date.now() + 2 * 60_000 });
    return done(res, { code });
  }

  if (req.method === 'POST' && path === '/desktop/exchange') {
    if (rateLimited(clientIp(req))) return send(res, 429, { error: 'rate_limited' });
    const body = await readJson(req);
    const c = codes.get(String(body.code || ''));
    codes.delete(String(body.code || ''));
    const verifier = String(body.verifier || '');
    if (!c || !verifier) return send(res, 400, { error: 'invalid_code' });
    const expected = Buffer.from(c.challenge);
    const got = Buffer.from(b64url(sha256(verifier)));
    if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) {
      return send(res, 400, { error: 'invalid_verifier' });
    }
    return send(res, 200, { key: c.key, username: c.username, name: c.name, litellm_host: CFG.litellmPublic });
  }

  return send(res, 404, 'Not found');
}

http
  .createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('error', { error: String(err && err.message) });
      if (!res.headersSent) send(res, 500, 'Error interno. Intenta de nuevo.');
    });
  })
  .listen(CFG.port, () => log('desktop-auth escuchando', { port: CFG.port, callback: CALLBACK }));
