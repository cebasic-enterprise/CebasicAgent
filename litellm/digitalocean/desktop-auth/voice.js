'use strict';

/**
 * Modo de voz de CeBasic Agent Desktop (piloto, solo admins): GPT-Live de OpenAI por WebRTC a
 * través de LiteLLM (POST /v1/live/sessions, LiteLLM >= 1.112).
 *
 *   app (offer SDP) → POST /desktop/voice/session → aquí: sesión válida + admin
 *     → LiteLLM /v1/live/sessions con la llave de voz del usuario → OpenAI → answer SDP → app
 *
 * El audio va directo entre la app y OpenAI; la llave de OpenAI solo vive en LiteLLM.
 * La configuración de la sesión (modelo, voz, instrucciones, delegación) se arma aquí y no
 * la puede cambiar la app. Delegación "client": cuando GPT-Live necesita datos, la app manda
 * la pregunta al chat de goose (el agente de siempre, con sus herramientas y permisos) y le
 * regresa el resultado.
 *
 * Llave de voz: una por usuario en LiteLLM (alias voice-<usuario>, user_id = usuario, solo el
 * modelo de voz, presupuesto propio), así el gasto queda por usuario y las llaves del chat no
 * pueden usar voz. El valor se deriva con HMAC del secreto del MCP: no se guarda en ningún lado
 * y nunca sale del servidor.
 */

const crypto = require('node:crypto');

/** model_name en litellm/config.yaml (openai/gpt-live-1.1). */
const VOICE_MODEL = 'gpt-live';
/** Voz de OpenAI: Luciérnaga, español de México (natural, femenina). Otra opción: 'destello' (masculina). */
const VOICE_NAME = 'luciernaga';
/** Tamaño máximo del cuerpo (offer SDP en JSON). */
const MAX_BODY_BYTES = 64 * 1024;
/** Inicios de voz por usuario en la ventana (además de los límites de LiteLLM). */
const START_LIMIT = 10;
const START_WINDOW_MS = 10 * 60_000;
const KEY_CACHE_MS = 10 * 60_000;
const LITELLM_TIMEOUT_MS = 25_000;

const VOICE_INSTRUCTIONS = [
  'Eres la voz de CeBasic Agent, el asistente de la empresa CeBasic. Hablas con un administrador.',
  'Habla siempre en español de México, natural, cálido y breve: una o dos frases por turno.',
  '',
  'Backchannel policy: Usa pocos sonidos de escucha y nunca compitas con quien habla.',
  '',
  'Interruption policy: Si el usuario te interrumpe, deja de hablar de inmediato y escucha lo que dice.',
  '',
  'Delegation policy:',
  'Backend tools:',
  '- Agente de CeBasic: consulta los datos del negocio con los permisos del usuario: ventas, inventario,',
  '  precios, comisiones, asistencia, sucursales y vendedores de Cebasic (el punto de venta); clientes,',
  '  contratos a crédito, pagos y cartera vencida de Credibasic (el sistema de créditos). Deja tablas y',
  '  gráficas en el chat de la app.',
  '',
  'Delegate to the backend when:',
  '- El usuario pregunta por cualquier dato del negocio (ventas, inventario, Credibasic, clientes, pagos,',
  '  asistencia, comisiones, sucursales, etc.), aunque parezca sencillo.',
  '- El usuario pide un reporte, una tabla, una gráfica o una acción.',
  '- Una corrección cambia lo que ya pediste al backend.',
  '',
  'Do not delegate when:',
  '- El usuario saluda, se despide o pide repetir algo que ya dijiste.',
  '- Necesitas una aclaración breve para entender qué quiere.',
  '',
  'Delegate to the backend before giving an answer that depends on backend work.',
  'Do not guess the result while waiting. Nunca inventes cifras, nombres, fechas ni resultados.',
  'Mientras esperas puedes decir algo corto, como «Déjame revisar».',
  'Cuando llegue el resultado, resúmelo en una o dos frases con lo más importante. No leas tablas',
  'ni listas completas: si hay tabla o gráfica, di «te dejé la tabla en el chat».',
  'Antes de pedir al backend algo que no sea solo consultar (enviar, crear, cambiar o borrar algo),',
  'confírmalo con el usuario en una frase y espera su «sí».',
  '',
  'Nombres: el sistema de créditos se llama Credibasic (algunos le dicen MobiPay; tú siempre di',
  'Credibasic). El punto de venta se llama Cebasic (algunos le dicen POS o Sistema Cebasic; tú di',
  'Cebasic). La empresa es CeBasic.',
].join('\n');

const GREETING =
  'Saluda ahora en español de México con una frase muy corta, por ejemplo «¿Qué necesitas?», y escucha.';

/** Sesión de GPT-Live que se crea para la app (no acepta cambios de la app). */
function sessionConfig() {
  return {
    model: VOICE_MODEL,
    instructions: VOICE_INSTRUCTIONS,
    input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: GREETING }] }],
    audio: { output: { voice: VOICE_NAME } },
    delegation: { type: 'client' },
  };
}

const MESSAGES = {
  failed: 'No pude iniciar la voz. Intenta de nuevo.',
  budget: 'Se acabó el saldo de voz de este mes. Pide a sistemas que lo amplíe.',
};

/**
 * @param {object} o
 * @param {string} o.litellmUrl    LiteLLM interno (http://litellm:4000)
 * @param {string} o.masterKey     para crear las llaves de voz
 * @param {string} o.secret        secreto para derivar las llaves de voz (DESKTOP_MCP_SECRET)
 * @param {number} o.maxBudget     USD por llave de voz y periodo
 * @param {string} o.budgetDuration periodo del presupuesto (p. ej. '30d')
 * @param {(msg: string, extra?: object) => void} o.log
 */
function createVoice({ litellmUrl, masterKey, secret, maxBudget, budgetDuration, log, fetchImpl = fetch }) {
  const keyCache = new Map(); // usuario -> vence (ms)
  const starts = new Map(); // usuario -> [ms]

  const voiceKey = (usuario) =>
    `sk-cbvoice-${crypto.createHmac('sha256', secret).update(`voice-key:${usuario}`).digest('base64url')}`;

  async function admin(path, body) {
    const r = await fetchImpl(`${litellmUrl}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${masterKey}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(LITELLM_TIMEOUT_MS),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`litellm ${path.split('?')[0]} ${r.status}`);
    return data;
  }

  /** Crea la llave de voz del usuario si no existe (force: la rehace). */
  async function ensureKey(usuario, force = false) {
    const hit = keyCache.get(usuario);
    if (!force && hit && hit > Date.now()) return;
    const alias = `voice-${usuario}`;
    if (force) {
      await admin('/key/delete', { key_aliases: [alias] }).catch(() => undefined);
    } else {
      const data = await admin(`/key/list?key_alias=${encodeURIComponent(alias)}&size=1`);
      if (Array.isArray(data.keys) && data.keys.length > 0) {
        keyCache.set(usuario, Date.now() + KEY_CACHE_MS);
        return;
      }
    }
    await admin('/key/generate', {
      key: voiceKey(usuario),
      key_alias: alias,
      user_id: usuario,
      models: [VOICE_MODEL],
      max_budget: maxBudget,
      budget_duration: budgetDuration,
      metadata: { client: 'cebasic-agent-desktop', uso: 'voz' },
    });
    keyCache.set(usuario, Date.now() + KEY_CACHE_MS);
  }

  async function createSession(usuario, sdp) {
    const r = await fetchImpl(`${litellmUrl}/v1/live/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${voiceKey(usuario)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: sessionConfig(), transport: { type: 'webrtc', sdp } }),
      signal: AbortSignal.timeout(LITELLM_TIMEOUT_MS),
    });
    const text = await r.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // respuesta que no es JSON
    }
    const answer = data && data.transport && data.transport.sdp;
    if (r.ok && typeof answer === 'string' && answer) return { ok: true, sdp: answer };
    return { ok: false, status: r.status, budget: /budget/i.test(text) };
  }

  /** Límite de inicios por usuario. */
  function rateLimited(usuario) {
    const now = Date.now();
    const list = (starts.get(usuario) || []).filter((t) => now - t < START_WINDOW_MS);
    list.push(now);
    starts.set(usuario, list);
    return list.length > START_LIMIT;
  }

  /**
   * Crea la sesión de voz. Regresa { status, body } para responder a la app; nunca incluye
   * detalles de LiteLLM ni de OpenAI.
   */
  async function start(usuario, sdp) {
    if (rateLimited(usuario)) {
      return { status: 429, body: { error: 'rate_limited', message: 'Demasiados intentos de voz. Espera unos minutos.' } };
    }
    let result;
    try {
      await ensureKey(usuario);
      result = await createSession(usuario, sdp);
      // Llave borrada, rotada o sin el modelo: se rehace una vez.
      if (!result.ok && result.status === 401) {
        await ensureKey(usuario, true);
        result = await createSession(usuario, sdp);
      }
    } catch {
      result = { ok: false, status: 0, budget: false };
    }
    log('voz', { usuario, ok: result.ok, seconds: null });
    if (result.ok) return { status: 201, body: { sdp: result.sdp } };
    if (result.budget) return { status: 402, body: { error: 'voice_budget', message: MESSAGES.budget } };
    return { status: 502, body: { error: 'voice_unavailable', message: MESSAGES.failed } };
  }

  /** La app avisa que terminó (solo para el log; el cobro lo lleva LiteLLM). */
  function end(usuario, seconds) {
    const s = Number(seconds);
    log('voz', { usuario, ok: true, seconds: Number.isFinite(s) && s >= 0 ? Math.round(s) : null });
    return { status: 200, body: { ok: true } };
  }

  return { start, end, voiceKey };
}

/** offer SDP razonable: texto que empieza con v=0. */
const validOffer = (sdp) => typeof sdp === 'string' && sdp.startsWith('v=0') && sdp.length <= MAX_BODY_BYTES;

module.exports = {
  createVoice,
  sessionConfig,
  validOffer,
  VOICE_MODEL,
  VOICE_NAME,
  VOICE_INSTRUCTIONS,
  MAX_BODY_BYTES,
  START_LIMIT,
};
