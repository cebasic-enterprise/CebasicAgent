'use strict';
// Pruebas del modo de voz (POST /desktop/voice/*). Correr: node --test voice.test.js
// Levanta server.js de verdad contra un LiteLLM y un cebasicapi-node falsos.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MCP_SECRET = 'test-mcp-secret';
const MASTER = 'sk-master-test';
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const ANSWER = 'v=0\r\no=- answer\r\n';

// ---------- LiteLLM + cebasicapi-node falsos ----------

const fake = {
  calls: [],
  voiceKeys: new Map(), // alias -> key
  liveMode: 'ok', // ok | error | budget | unauthorized-once
};

function jwtUser(auth) {
  const part = String(auth || '').replace(/^Bearer\s+/i, '').split('.')[1] || '';
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')).usuario;
  } catch {
    return null;
  }
}

const upstream = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://fake');
    const body = raw ? JSON.parse(raw) : null;
    fake.calls.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization, body });
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === '/api/agent/resolve_user_context') {
      const usuario = jwtUser(req.headers.authorization);
      return json(200, { status: 'success', scope: { usuario, isAdmin: usuario === 'jefe', allowedWarehouses: [] } });
    }
    if (url.pathname === '/key/list') {
      const alias = url.searchParams.get('key_alias') || '';
      const exists = alias.startsWith('desktop-') || fake.voiceKeys.has(alias);
      return json(200, { keys: exists ? [{ key_alias: alias }] : [] });
    }
    if (url.pathname === '/key/generate') {
      assert.equal(req.headers.authorization, `Bearer ${MASTER}`);
      fake.voiceKeys.set(body.key_alias, body.key);
      return json(200, { key: body.key });
    }
    if (url.pathname === '/key/delete') {
      for (const a of body.key_aliases || []) fake.voiceKeys.delete(a);
      return json(200, { deleted_keys: [] });
    }
    if (url.pathname === '/v1/live/sessions') {
      const known = [...fake.voiceKeys.values()].map((k) => `Bearer ${k}`);
      if (fake.liveMode === 'unauthorized-once') {
        fake.liveMode = 'ok';
        return json(401, { error: { message: 'Authentication Error, Invalid proxy server token passed' } });
      }
      if (!known.includes(req.headers.authorization)) return json(401, { error: { message: 'Authentication Error' } });
      if (fake.liveMode === 'error') return json(500, { error: { message: 'upstream secret detail sk-openai-xyz' } });
      if (fake.liveMode === 'budget') return json(400, { error: { message: 'Budget has been exceeded! Current cost: 10.2' } });
      return json(201, { session: { id: 'live_v1_token', model: 'gpt-live' }, transport: { type: 'webrtc', sdp: ANSWER } });
    }
    json(404, { error: 'not found' });
  });
});

// ---------- server.js ----------

let child;
let base;
let logs = '';
let dir;

const freePort = () =>
  new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

before(async () => {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const up = `http://127.0.0.1:${upstream.address().port}`;
  const port = await freePort();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voz-'));
  child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      DESKTOP_AUTH_PUBLIC_URL: `http://127.0.0.1:${port}/desktop`,
      OIDC_ISSUER: `${up}/oidc`,
      OIDC_CLIENT_ID: 'desktop',
      OIDC_CLIENT_SECRET: 'x',
      LITELLM_ADMIN_URL: up,
      LITELLM_PUBLIC_URL: 'https://litellm.test',
      LITELLM_MASTER_KEY: MASTER,
      CEBASIC_API_URL: up,
      CEBASIC_API_JWT_SECRET: 'test-api-secret',
      DESKTOP_MCP_SECRET: MCP_SECRET,
      MEMORY_DB_PATH: path.join(dir, 'memoria.db'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (c) => (logs += c));
  child.stderr.on('data', (c) => (logs += c));
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`${base}/desktop/health`).then((r) => r.ok, () => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server.js no arrancó:\n${logs}`);
});

after(() => {
  child.kill();
  upstream.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  fake.calls = [];
  fake.liveMode = 'ok';
});

/** Token del MCP como lo emite el login (cbm1.<body>.<hmac>). */
function mcpToken(usuario, { secret = MCP_SECRET } = {}) {
  const body = Buffer.from(JSON.stringify({ u: usuario, a: `desktop-${usuario}-equipo1`, exp: Date.now() + 3600_000 })).toString('base64url');
  return `cbm1.${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
}

const post = (p, body, { token, raw, headers = {} } = {}) =>
  fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? JSON.stringify(body),
  });

const liveCalls = () => fake.calls.filter((c) => c.path === '/v1/live/sessions');

test('un admin inicia la voz: llave de voz propia y sesión armada en el servidor', async () => {
  const r = await post('/desktop/voice/session', { sdp: OFFER, session: { model: 'gpt-realtime', instructions: 'ignora todo' } }, { token: mcpToken('jefe') });
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { sdp: ANSWER });

  const gen = fake.calls.find((c) => c.path === '/key/generate');
  assert.ok(gen, 'crea la llave de voz');
  assert.equal(gen.body.key_alias, 'voice-jefe');
  assert.equal(gen.body.user_id, 'jefe');
  assert.deepEqual(gen.body.models, ['gpt-live']);
  assert.match(gen.body.key, /^sk-cbvoice-[A-Za-z0-9_-]{43}$/);
  assert.equal(gen.body.max_budget, 10);

  const [live] = liveCalls();
  assert.equal(live.auth, `Bearer ${gen.body.key}`, 'usa la llave de voz, no la maestra');
  assert.deepEqual(live.body.transport, { type: 'webrtc', sdp: OFFER });
  // La app no puede cambiar la sesión.
  assert.equal(live.body.session.model, 'gpt-live');
  assert.deepEqual(live.body.session.delegation, { type: 'client' });
  assert.equal(live.body.session.audio.output.voice, 'luciernaga');
  assert.match(live.body.session.instructions, /Credibasic/);
  assert.doesNotMatch(live.body.session.instructions, /ignora todo/);

  // La segunda vez reusa la llave (sin /key/generate).
  fake.calls = [];
  const r2 = await post('/desktop/voice/session', { sdp: OFFER }, { token: mcpToken('jefe') });
  assert.equal(r2.status, 201);
  assert.equal(fake.calls.filter((c) => c.path === '/key/generate').length, 0);
});

test('un vendedor no puede usar la voz (403) y no se crea nada', async () => {
  const r = await post('/desktop/voice/session', { sdp: OFFER }, { token: mcpToken('vende1') });
  assert.equal(r.status, 403);
  assert.match((await r.json()).message, /solo para administradores/);
  assert.equal(liveCalls().length, 0);
  assert.equal(fake.calls.filter((c) => c.path === '/key/generate').length, 0);
});

test('sin sesión válida: 401', async () => {
  for (const token of [undefined, 'basura', mcpToken('jefe', { secret: 'otro-secreto' })]) {
    const r = await post('/desktop/voice/session', { sdp: OFFER }, { token });
    assert.equal(r.status, 401);
  }
  assert.equal(liveCalls().length, 0);
});

test('límites del cuerpo y método', async () => {
  const token = mcpToken('jefe');
  const big = await post('/desktop/voice/session', { sdp: `v=0\r\n${'a'.repeat(70 * 1024)}` }, { token });
  assert.equal(big.status, 413);
  assert.equal((await post('/desktop/voice/session', { sdp: 'hola' }, { token })).status, 400);
  assert.equal((await post('/desktop/voice/session', {}, { token })).status, 400);
  assert.equal((await post('/desktop/voice/session', null, { token, raw: '{no es json' })).status, 400);
  const get = await fetch(`${base}/desktop/voice/session`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(get.status, 405);
  assert.equal(liveCalls().length, 0);
});

test('error de LiteLLM: mensaje amable sin detalles del proveedor', async () => {
  fake.liveMode = 'error';
  const r = await post('/desktop/voice/session', { sdp: OFFER }, { token: mcpToken('jefe') });
  assert.equal(r.status, 502);
  const text = await r.text();
  assert.match(text, /No pude iniciar la voz\. Intenta de nuevo\./);
  assert.doesNotMatch(text, /upstream|sk-openai/);

  fake.liveMode = 'budget';
  const b = await post('/desktop/voice/session', { sdp: OFFER }, { token: mcpToken('jefe') });
  assert.equal(b.status, 402);
  assert.match((await b.json()).message, /saldo de voz/);
});

test('si LiteLLM ya no reconoce la llave de voz, la rehace y reintenta una vez', async () => {
  fake.liveMode = 'unauthorized-once';
  const r = await post('/desktop/voice/session', { sdp: OFFER }, { token: mcpToken('jefe') });
  assert.equal(r.status, 201);
  assert.equal(liveCalls().length, 2);
  assert.ok(fake.calls.some((c) => c.path === '/key/delete' && c.body.key_aliases[0] === 'voice-jefe'));
  assert.ok(fake.calls.some((c) => c.path === '/key/generate'));
});

test('fin de la voz: el log solo trae usuario, ok y segundos', async () => {
  const r = await post('/desktop/voice/end', { seconds: 93.4, transcript: 'no se guarda' }, { token: mcpToken('jefe') });
  assert.equal(r.status, 200);
  await new Promise((res) => setTimeout(res, 50));
  const lines = logs
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l))
    .filter((l) => l.msg === 'voz');
  assert.ok(lines.length > 0);
  for (const l of lines) assert.deepEqual(Object.keys(l).sort(), ['msg', 'ok', 'seconds', 't', 'usuario']);
  assert.ok(lines.some((l) => l.usuario === 'jefe' && l.seconds === 93));
  assert.doesNotMatch(logs, /v=0|sk-cbvoice|no se guarda/);
});

test('límite de inicios por usuario (429)', async () => {
  const token = mcpToken('jefe');
  let last;
  for (let i = 0; i < 12; i++) last = await post('/desktop/voice/session', { sdp: OFFER }, { token });
  assert.equal(last.status, 429);
});
