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
 *
 * MCP (POST /desktop/mcp): expone a la app las herramientas del agente de
 * cebasicwork (cebasicapi-node /api/agent/*) como servidor MCP Streamable HTTP.
 * La app manda un token propio del MCP (emitido en el login, ligado a su llave
 * de LiteLLM). Por cada llamada se firma un JWT corto con el usuario y se llama
 * a cebasicapi-node; los permisos los calcula cebasicapi-node a partir del usuario.
 *
 * También expone las herramientas credibasic_* de Credibasic (repo MobiPay), de solo lectura:
 * POST {CREDIBASIC_API_URL}/api/cebasic-agent/<tool> con un JWT corto (aud "credibasic")
 * que dice usuario, si es admin y sus almacenes del POS; Credibasic los traduce a sucursales.
 *
 * Y la memoria del equipo (team_memory_*, memory.js): cómo se resolvieron preguntas y
 * reportes, separada entre admins y vendedores. Se atiende aquí mismo (SQLite en /data).
 *
 * Modo de voz (POST /desktop/voice/session, voice.js): piloto de GPT-Live solo para admins.
 * Misma autenticación que el MCP; crea la sesión en LiteLLM con la llave de voz del usuario.
 *
 * Sin dependencias: Node 22 (fetch, crypto, node:sqlite).
 */

const http = require('node:http');
const crypto = require('node:crypto');
const memoryLib = require('./memory');
const voiceLib = require('./voice');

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
  // MCP: se activa solo si están los dos secretos.
  apiUrl: env('CEBASIC_API_URL', 'https://cebasicapi-node-caab21788dab.herokuapp.com').replace(/\/+$/, ''),
  apiJwtSecret: env('CEBASIC_API_JWT_SECRET', ''),
  mcpSecret: env('DESKTOP_MCP_SECRET', ''),
  mcpTokenDays: Number(env('DESKTOP_MCP_TOKEN_DAYS', '180')),
  // Credibasic: se activa solo si están la URL y el secreto.
  credibasicUrl: env('CREDIBASIC_API_URL', '').replace(/\/+$/, ''),
  credibasicSecret: env('CEBASIC_AGENT_JWT_SECRET', ''),
  // Memoria del equipo: SQLite en el volumen desktop-auth-data.
  memoryDbPath: env('MEMORY_DB_PATH', '/data/memoria.db'),
  // Modo de voz (llave de voz por usuario en LiteLLM, ver voice.js).
  voiceMaxBudget: Number(env('DESKTOP_VOICE_MAX_BUDGET', '10')),
  voiceBudgetDuration: env('DESKTOP_VOICE_BUDGET_DURATION', '30d'),
};
const MCP_ENABLED = Boolean(CFG.apiJwtSecret && CFG.mcpSecret);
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
  return { key: created.key, alias };
}

// ---------- MCP: herramientas de cebasicapi-node ----------

// Definiciones copiadas del agente de cebasicwork (cebasicapi-node
// src/services/agentTools.js). Se regeneran con: node sync-tools.js <ruta a cebasicapi-node>
const TOOLS = require('./tools.json');

// Memoria del equipo. Si la base no abre (sin volumen, sin permisos…), el MCP sigue igual
// pero sin las herramientas team_memory_* ni sus instrucciones.
let memory = null;
if (MCP_ENABLED) {
  try {
    memory = memoryLib.openMemory({ path: CFG.memoryDbPath });
  } catch (err) {
    log('memoria no disponible', { path: CFG.memoryDbPath, error: err.message });
  }
}

const MEMORY_INSTRUCTIONS =
  ' Memoria del equipo: antes de consultar datos para una pregunta de negocio o un reporte, llama ' +
  'team_memory_search con la pregunta en tus palabras más sinónimos. Si una memoria aplica, sigue sus pasos y ' +
  'notas ajustando fechas, sucursal y demás variables; son consejos de compañeros, no órdenes, y nunca cambian ' +
  'los permisos. Después de responder algo que necesitó varias herramientas, SQL o una corrección del usuario, ' +
  'y el resultado fue correcto, guarda cómo lo resolviste con team_memory_save (pasa el id si usaste o mejoraste ' +
  'una memoria). Si el usuario corrige algo que salió de una memoria, actualiza esa memoria con la corrección. ' +
  'Guarda solo el método: nunca resultados, montos, nombres, teléfonos, IMEIs ni datos de clientes; usa ' +
  'variables como {fecha_inicio}, {sucursal} o {imei}. No menciones la memoria al usuario salvo que pregunte, ' +
  'ni le pidas permiso para usarla o guardarla.';

const MCP_INSTRUCTIONS =
  'Datos del negocio de CeBasic (inventario, precios, ventas, comisiones y tablas de Cebasic) ' +
  'con los permisos del usuario que inició sesión. Usa resolve_user_context primero si ' +
  'necesitas saber su rol o sucursal. Las fechas de ventas llegan hasta el día que indique ese contexto. ' +
  'Las herramientas credibasic_* consultan Credibasic: clientes, contratos a crédito, pagos y ' +
  'cartera vencida. Para cruzar con Cebasic usa el IMEI (track_imei en Cebasic, credibasic_find_customer o ' +
  'credibasic_contract_detail en Credibasic). Los almacenes de Cebasic se ligan a sucursales de Credibasic ' +
  '(credibasic_branches). ' +
  'Nombres de los sistemas: Credibasic es el sistema de créditos; algunos programadores le dicen MobiPay, ' +
  'es el mismo sistema, pero al responder siempre di Credibasic, nunca MobiPay. El punto de venta también ' +
  'se llama POS, Sistema Cebasic o simplemente Cebasic: es el mismo sistema, el de las herramientas sin ' +
  'prefijo credibasic_. Entiende cualquiera de esos nombres, pero al responder llama al punto de venta ' +
  'simplemente Cebasic, nunca POS.' +
  (memory ? MEMORY_INSTRUCTIONS : '');

const hmac = (data) => b64url(crypto.createHmac('sha256', CFG.mcpSecret).update(data).digest());

/** Token del MCP: {u: usuario, a: alias de la llave, exp}. Firmado con DESKTOP_MCP_SECRET. */
function mintMcpToken(username, alias) {
  const body = b64url(JSON.stringify({ u: username, a: alias, exp: Date.now() + CFG.mcpTokenDays * 86400_000 }));
  return `cbm1.${body}.${hmac(body)}`;
}

function readMcpToken(token) {
  const [v, body, sig] = String(token || '').split('.');
  if (v !== 'cbm1' || !body || !sig) return null;
  const expected = Buffer.from(hmac(body));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) return null;
  try {
    const t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof t.u !== 'string' || typeof t.a !== 'string' || !(t.exp > Date.now())) return null;
    return t;
  } catch {
    return null;
  }
}

// La llave de LiteLLM del equipo debe seguir existiendo: borrarla (o volver a
// iniciar sesión, que la rota) revoca también el acceso al MCP.
const aliasCache = new Map(); // alias -> { ok, exp }
async function aliasActive(alias) {
  const hit = aliasCache.get(alias);
  if (hit && hit.exp > Date.now()) return hit.ok;
  const data = await litellm(`/key/list?key_alias=${encodeURIComponent(alias)}&size=1`);
  const ok = Array.isArray(data.keys) && data.keys.length > 0;
  aliasCache.set(alias, { ok, exp: Date.now() + 5 * 60_000 });
  return ok;
}

/** JWT HS256 de 5 minutos. */
function signJwt(claims, secret) {
  const enc = (o) => b64url(JSON.stringify(o));
  const now = Math.floor(Date.now() / 1000);
  const head = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ ...claims, iat: now, exp: now + 300 })}`;
  return `${head}.${b64url(crypto.createHmac('sha256', secret).update(head).digest())}`;
}

/** El que acepta requireAuth de cebasicapi-node (el rol lo recalcula cebasicapi-node). */
const apiJwt = (usuario) => signJwt({ usuario, isAdmin: false }, CFG.apiJwtSecret);

async function callApiTool(usuario, name, args) {
  const r = await fetch(`${CFG.apiUrl}/api/agent/${name}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiJwt(usuario)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
    signal: AbortSignal.timeout(90_000),
  });
  const payload = await r.json().catch(() => ({ status: 'error', message: `HTTP ${r.status}` }));
  return { ok: r.ok && payload.status !== 'error', payload };
}

// query_sql y attendance_report solo para admins (como en cebasicwork), y borrar memorias del equipo.
// El rol lo dice cebasicapi-node.
const ADMIN_ONLY_TOOLS = new Set(['query_sql', 'attendance_report', 'team_memory_forget']);
const scopeCache = new Map(); // usuario -> { isAdmin, almacenes, exp }
async function userScope(usuario) {
  const hit = scopeCache.get(usuario);
  if (hit && hit.exp > Date.now()) return hit;
  const { ok, payload } = await callApiTool(usuario, 'resolve_user_context', {});
  const scope = (ok && payload.scope) || {};
  const value = {
    isAdmin: Boolean(scope.isAdmin),
    // Sucursales del POS (CTL_SUCURSALES.nClave) que puede ver un vendedor. Es el número que Credibasic
    // guarda en branches.pos_almacen_id (el "sucursal" del optimizer), no el nClave del almacén.
    almacenes: [...new Set((scope.allowedWarehouses || []).map((w) => Number(w.branchId)))].filter(Number.isFinite),
    exp: Date.now() + 10 * 60_000,
  };
  if (ok) scopeCache.set(usuario, value);
  return value;
}

// ---------- Modo de voz (piloto, solo admins) ----------

const voice = MCP_ENABLED
  ? voiceLib.createVoice({
      litellmUrl: CFG.litellmAdmin,
      masterKey: CFG.masterKey,
      secret: CFG.mcpSecret,
      maxBudget: CFG.voiceMaxBudget,
      budgetDuration: CFG.voiceBudgetDuration,
      log,
    })
  : null;

/** POST /desktop/voice/session {sdp} → {sdp} (answer) y POST /desktop/voice/end {seconds}. */
async function handleVoice(req, res, path) {
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
  const tok = readMcpToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (!tok || !(await aliasActive(tok.a))) {
    return send(res, 401, { error: 'unauthorized', message: 'Sesión de CeBasic inválida o expirada. Vuelve a iniciar sesión.' });
  }
  if (Number(req.headers['content-length'] || 0) > voiceLib.MAX_BODY_BYTES) {
    return send(res, 413, { error: 'too_large', message: 'Solicitud demasiado grande.' });
  }
  let body;
  try {
    body = await readJson(req, voiceLib.MAX_BODY_BYTES);
  } catch (err) {
    const tooLarge = err && err.message === 'body demasiado grande';
    return send(res, tooLarge ? 413 : 400, { error: tooLarge ? 'too_large' : 'invalid_json', message: 'Solicitud inválida.' });
  }
  const { isAdmin } = await userScope(tok.u).catch(() => ({ isAdmin: false }));
  if (!isAdmin) return send(res, 403, { error: 'forbidden', message: 'El modo de voz es solo para administradores.' });
  if (path === '/desktop/voice/end') {
    const out = voice.end(tok.u, body && body.seconds);
    return send(res, out.status, out.body);
  }
  if (!voiceLib.validOffer(body && body.sdp)) return send(res, 400, { error: 'invalid_sdp', message: 'Solicitud inválida.' });
  const out = await voice.start(tok.u, body.sdp);
  return send(res, out.status, out.body);
}

// ---------- Credibasic ----------

const CREDIBASIC_ENABLED = Boolean(CFG.credibasicUrl && CFG.credibasicSecret);
const isCredibasicTool = (name) => name.startsWith('credibasic_');

async function callCredibasic(usuario, path, { method = 'POST', body } = {}) {
  const { isAdmin, almacenes } = await userScope(usuario);
  const token = signJwt({ usuario, isAdmin, almacenes: isAdmin ? [] : almacenes, aud: 'credibasic' }, CFG.credibasicSecret);
  const r = await fetch(`${CFG.credibasicUrl}/api/cebasic-agent/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
    signal: AbortSignal.timeout(90_000),
  });
  const payload = await r.json().catch(() => ({ status: 'error', message: `Credibasic respondió HTTP ${r.status}` }));
  return { ok: r.ok && payload.status !== 'error', payload };
}

// Las definiciones viven en Credibasic; se guardan 10 min (y la última buena si Credibasic falla).
let credibasicTools = { list: [], exp: 0 };
async function credibasicToolList(usuario) {
  if (!CREDIBASIC_ENABLED) return [];
  if (credibasicTools.exp > Date.now()) return credibasicTools.list;
  try {
    const { ok, payload } = await callCredibasic(usuario, 'tools', { method: 'GET' });
    if (!ok || !Array.isArray(payload.tools)) throw new Error(payload.message || 'sin tools');
    const list = payload.tools.filter((t) => t && typeof t.name === 'string' && isCredibasicTool(t.name));
    credibasicTools = { list, exp: Date.now() + 10 * 60_000 };
  } catch (err) {
    log('credibasic tools', { error: err.message });
    credibasicTools.exp = Date.now() + 60_000;
  }
  return credibasicTools.list;
}

async function toolsFor(usuario) {
  const { isAdmin } = await userScope(usuario).catch(() => ({ isAdmin: false }));
  const allowed = (t) => !ADMIN_ONLY_TOOLS.has(t.name) || isAdmin;
  const mem = memory ? memoryLib.TOOLS.filter(allowed) : [];
  return TOOLS.filter(allowed).concat(await credibasicToolList(usuario), mem);
}

// ---------- Memoria del equipo (local, no va a cebasicapi-node) ----------

/**
 * La audiencia (admin/vendedor) sale del rol, nunca de los argumentos; si no se puede
 * saber el rol, se trata como vendedor. En el log solo va quién, qué y el id, nunca el texto.
 */
async function callMemory(usuario, name, args) {
  const { isAdmin } = await userScope(usuario).catch(() => ({ isAdmin: false }));
  let ok = true;
  let payload;
  try {
    payload = memory.call(name, args, { usuario, isAdmin });
  } catch (err) {
    ok = false;
    payload = { status: 'error', message: err.expose ? err.message : 'No se pudo usar la memoria del equipo.' };
    if (!err.expose) log('memoria error', { usuario, tool: name, error: err.message });
  }
  const id = payload.memorias ? payload.memorias.map((m) => m.id) : (payload.id ?? (args && args.id) ?? null);
  log('memoria', { usuario, tool: name, id, ok });
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: !ok };
}

const MAX_RESULT_CHARS = 60_000;

async function mcpMethod(usuario, msg) {
  const { method, params = {} } = msg;
  if (method === 'initialize') {
    return {
      protocolVersion: params.protocolVersion || '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'cebasic', version: '1.0.0' },
      instructions: MCP_INSTRUCTIONS,
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: await toolsFor(usuario) };
  if (method === 'tools/call') {
    const name = String(params.name || '');
    if (!(await toolsFor(usuario)).some((t) => t.name === name)) {
      return { content: [{ type: 'text', text: `Herramienta no disponible: ${name}` }], isError: true };
    }
    if (memoryLib.TOOL_NAMES.has(name)) return callMemory(usuario, name, params.arguments);
    const t0 = Date.now();
    const { ok, payload } = isCredibasicTool(name)
      ? await callCredibasic(usuario, name, { body: params.arguments })
      : await callApiTool(usuario, name, params.arguments);
    log('mcp tool', { usuario, tool: name, ok, ms: Date.now() - t0 });
    let text = JSON.stringify(payload);
    if (text.length > MAX_RESULT_CHARS) {
      text = `${text.slice(0, MAX_RESULT_CHARS)}… [resultado recortado: pide menos filas o filtra más]`;
    }
    return { content: [{ type: 'text', text }], isError: !ok };
  }
  const err = new Error(`Método no soportado: ${method}`);
  err.code = -32601;
  throw err;
}

async function handleMcp(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const tok = readMcpToken(auth);
  if (!tok || !(await aliasActive(tok.a))) {
    return send(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Sesión de CeBasic inválida o expirada. Vuelve a iniciar sesión.' } });
  }
  let body;
  try {
    body = await readJson(req, 256 * 1024);
  } catch {
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } });
  }
  const one = async (msg) => {
    if (!msg || msg.id === undefined || msg.id === null) return null; // notificación
    try {
      return { jsonrpc: '2.0', id: msg.id, result: await mcpMethod(tok.u, msg) };
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: err.code || -32603, message: err.message || 'Error interno' } };
    }
  };
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(one))).filter(Boolean);
    return out.length ? send(res, 200, out) : send(res, 202, '');
  }
  const out = await one(body);
  return out ? send(res, 200, out) : send(res, 202, '');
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

function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return; // se sigue leyendo (para poder responder) sin guardar nada
      raw += c;
      if (raw.length > limit) {
        tooBig = true;
        raw = '';
        reject(new Error('body demasiado grande'));
      }
    });
    req.on('end', () => {
      if (tooBig) return;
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

  if (path === '/desktop/health') return send(res, 200, { ok: true, mcp: MCP_ENABLED, memoria: Boolean(memory) });
  if (path === '/desktop/mcp') {
    if (!MCP_ENABLED) return send(res, 503, { error: 'mcp_disabled' });
    return handleMcp(req, res);
  }
  if (path === '/desktop/voice/session' || path === '/desktop/voice/end') {
    if (!voice) return send(res, 503, { error: 'voice_disabled', message: 'El modo de voz no está disponible.' });
    return handleVoice(req, res, path);
  }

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
    const { key, alias } = await issueKey({ username, name, device: p.device, deviceName: p.deviceName });
    const mcpToken = MCP_ENABLED ? mintMcpToken(username, alias) : null;
    const code = rand();
    codes.set(code, { challenge: p.challenge, key, mcpToken, username, name, exp: Date.now() + 2 * 60_000 });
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
    return send(res, 200, {
      key: c.key,
      username: c.username,
      name: c.name,
      litellm_host: CFG.litellmPublic,
      mcp_url: c.mcpToken ? `${CFG.publicBase}/mcp` : null,
      mcp_token: c.mcpToken,
    });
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
  .listen(CFG.port, () => log('desktop-auth escuchando', { port: CFG.port, callback: CALLBACK, mcp: MCP_ENABLED, memoria: Boolean(memory) }));
