'use strict';

/**
 * Memoria del equipo para CeBasic Agent Desktop.
 *
 * Guarda CÓMO se resolvió una pregunta o un reporte (herramientas, argumentos, SQL,
 * aclaraciones y correcciones del usuario), nunca los resultados, para que otro
 * usuario con una pregunta parecida lo resuelva igual. El agente busca y guarda solo;
 * el usuario no ve nada nuevo.
 *
 * Dos memorias separadas: lo que guarda un admin queda para admins ('admin') y lo que
 * guarda un vendedor, para vendedores ('vendedor'). El rol lo pone el servidor, nunca
 * el modelo. Un vendedor solo ve y modifica las de vendedores; un admin ve las dos.
 *
 * SQLite de Node (node:sqlite) con búsqueda de texto completo FTS5. Sin dependencias.
 */

const LIMITS = { question: 300, keywords: 300, steps: 4000, notes: 1500 };
const MAX_PER_AUDIENCE = 1000;
const MAX_RESULTS = 5;
const MAX_TERMS = 16;

// Palabras que no ayudan a encontrar una pregunta parecida (ya sin acentos).
const STOPWORDS = new Set(
  (
    'que cuanto cuantos cuanta cuantas como cual cuales del los las les por para con sin una uno unos unas ' +
    'mis tus sus este esta esto estos estas ese esa eso esos esas hay hoy son fue ser era tiene tienen tengo ' +
    'dame dime quiero queria saber puedes podrias favor necesito muestrame cuando donde quien quienes pero ' +
    'the and for what how'
  ).split(' ')
);

/** Error con mensaje para el modelo (validación); los demás se tratan como error interno. */
const fail = (message) => Object.assign(new Error(message), { expose: true });

/** Minúsculas y sin acentos; la ñ queda como n, igual que en el índice FTS5. */
const fold = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Para comparar preguntas: sin acentos, signos ni espacios de más. */
const normalizeQuestion = (s) => fold(s).replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Texto libre → consulta FTS5: cada palabra útil (3+ letras, sin muletillas) como prefijo
 * de hasta 5 letras ("vendi"* encuentra vendí, vendió, vendidos), unidas con OR.
 * Solo pasan letras y números, entre comillas: el texto nunca se interpreta como sintaxis FTS5.
 */
function buildMatch(query) {
  const terms = new Set();
  for (const tok of fold(query).split(/[^a-z0-9]+/)) {
    if (tok.length < 3 || STOPWORDS.has(tok)) continue;
    terms.add(tok.slice(0, 5));
    if (terms.size >= MAX_TERMS) break;
  }
  return [...terms].map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
}

/** Respaldo contra datos de clientes: correos, CURP y números largos (teléfonos, IMEI, cuentas). */
function sanitize(s) {
  return String(s)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '{correo}')
    .replace(/[A-Z]{4}\d{6}[HM][A-Z]{5}[A-Z0-9]\d/gi, '{curp}')
    .replace(/\d{10,}/g, '{numero}');
}

/** Campos de texto de team_memory_save, limpios. Los vacíos o ausentes no se incluyen. */
function readFields(input) {
  const out = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    let v = input[key];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v = v.join(', ');
    if (typeof v === 'object') throw fail(`${key} debe ser texto.`);
    v = sanitize(String(v).trim());
    if (!v) continue;
    if (v.length > max) throw fail(`${key} es demasiado largo: ${v.length} caracteres (máx. ${max}). Resúmelo y vuelve a guardar.`);
    out[key] = v;
  }
  return out;
}

function readId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw fail('id inválido: usa el id numérico que devolvió team_memory_search.');
  return id;
}

// node:sqlite es experimental en Node 22 y avisa al cargarse. Se calla solo esa
// advertencia (las demás siguen saliendo) para no ensuciar el log en cada arranque.
function loadSqlite() {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type;
    if (type === 'ExperimentalWarning' && /sqlite/i.test(String((warning && warning.message) || warning))) return;
    return emitWarning.call(this, warning, ...rest);
  };
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY,
    audience TEXT NOT NULL CHECK (audience IN ('admin', 'vendedor')),
    question TEXT NOT NULL,
    keywords TEXT NOT NULL DEFAULT '',
    steps TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    uses INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memories_audience ON memories (audience);
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    question, keywords, steps, notes,
    content = 'memories', content_rowid = 'id',
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts (rowid, question, keywords, steps, notes)
    VALUES (new.id, new.question, new.keywords, new.steps, new.notes);
  END;
  CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts (memories_fts, rowid, question, keywords, steps, notes)
    VALUES ('delete', old.id, old.question, old.keywords, old.steps, old.notes);
  END;
  CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts (memories_fts, rowid, question, keywords, steps, notes)
    VALUES ('delete', old.id, old.question, old.keywords, old.steps, old.notes);
    INSERT INTO memories_fts (rowid, question, keywords, steps, notes)
    VALUES (new.id, new.question, new.keywords, new.steps, new.notes);
  END;
`;

/**
 * Abre (o crea) la base. Lanza error si no se puede: quien llama decide no ofrecer la memoria.
 * @param {{path?: string, cap?: number, now?: () => string}} [opts] cap = máximo de memorias por audiencia.
 */
function openMemory({ path = '/data/memoria.db', cap = MAX_PER_AUDIENCE, now = () => new Date().toISOString() } = {}) {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path);
  let q;
  try {
    db.exec(SCHEMA);
    q = {
      // bm25: pesa más la pregunta (3) y las palabras clave (2) que las notas (1) y los pasos (0.5).
      // Más negativo = mejor; los usos lo empujan un poco (hasta 30 %).
      search: db.prepare(`
        SELECT m.id, m.question, m.keywords, m.steps, m.notes, m.uses, m.updated_at
        FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
        WHERE memories_fts MATCH ? AND (m.audience = 'vendedor' OR ?)
        ORDER BY bm25(memories_fts, 3.0, 2.0, 0.5, 1.0) * (1.0 + 0.03 * MIN(m.uses, 10))
        LIMIT ?`),
      byId: db.prepare('SELECT id, audience FROM memories WHERE id = ?'),
      questions: db.prepare('SELECT id, question FROM memories WHERE audience = ?'),
      count: db.prepare('SELECT COUNT(*) AS n FROM memories WHERE audience = ?'),
      insert: db.prepare(`
        INSERT INTO memories (audience, question, keywords, steps, notes, created_by, updated_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      // NULL = ese campo no se mandó y se queda como estaba.
      update: db.prepare(`
        UPDATE memories SET
          question = COALESCE(?, question), keywords = COALESCE(?, keywords),
          steps = COALESCE(?, steps), notes = COALESCE(?, notes),
          uses = uses + 1, updated_by = ?, updated_at = ?
        WHERE id = ?`),
      remove: db.prepare('DELETE FROM memories WHERE id = ?'),
    };
  } catch (err) {
    db.close();
    throw err;
  }

  const visible = (row, isAdmin) => row.audience === 'vendedor' || Boolean(isAdmin);

  function update(id, f, usuario) {
    const or = (v) => (v === undefined ? null : v);
    q.update.run(or(f.question), or(f.keywords), or(f.steps), or(f.notes), String(usuario ?? ''), now(), id);
  }

  /** Hasta 5 memorias parecidas que el usuario puede ver. Sin autores. */
  function search(query, { isAdmin = false } = {}) {
    const text = typeof query === 'string' ? query.trim() : '';
    if (!text) throw fail('Falta query: la pregunta con tus palabras y sinónimos.');
    const match = buildMatch(text.slice(0, 1000));
    if (!match) return [];
    return q.search.all(match, isAdmin ? 1 : 0, MAX_RESULTS).map((r) => ({
      id: r.id,
      pregunta: r.question,
      palabras_clave: r.keywords,
      pasos: r.steps,
      notas: r.notes,
      usos: r.uses,
      actualizado: String(r.updated_at).slice(0, 10),
    }));
  }

  /**
   * Con id: actualiza esa memoria (si el usuario la puede ver) y suma un uso.
   * Sin id: si ya hay una con la misma pregunta en su audiencia la actualiza; si no, crea una.
   */
  function save(input, { usuario, isAdmin = false } = {}) {
    const src = input && typeof input === 'object' ? input : {};
    const id = readId(src.id);
    const f = readFields(src);
    if (id) {
      const row = q.byId.get(id);
      if (!row || !visible(row, isAdmin)) throw fail(`No existe la memoria ${id} o no la puedes modificar.`);
      update(id, f, usuario);
      return { id, accion: 'actualizado' };
    }
    if (!f.question) throw fail('Falta question: la pregunta generalizada.');
    if (!f.steps) throw fail('Falta steps: cómo se resolvió (herramientas, argumentos y SQL).');
    const norm = normalizeQuestion(f.question);
    if (!norm) throw fail('question debe tener palabras.');
    const audience = isAdmin ? 'admin' : 'vendedor';
    const same = q.questions.all(audience).find((r) => normalizeQuestion(r.question) === norm);
    if (same) {
      update(same.id, f, usuario);
      return { id: same.id, accion: 'actualizado' };
    }
    if (q.count.get(audience).n >= cap) {
      throw fail(`La memoria del equipo está llena (${cap} memorias). Actualiza una parecida pasando su id.`);
    }
    const who = String(usuario ?? '');
    const stamp = now();
    const { lastInsertRowid } = q.insert.run(audience, f.question, f.keywords || '', f.steps, f.notes || '', who, who, stamp, stamp);
    return { id: Number(lastInsertRowid), accion: 'creado' };
  }

  /** Solo admins. */
  function forget(rawId, { isAdmin = false } = {}) {
    if (!isAdmin) throw fail('Solo un administrador puede borrar memorias del equipo.');
    const id = readId(rawId);
    if (!id) throw fail('Falta id.');
    if (!q.remove.run(id).changes) throw fail(`No existe la memoria ${id}.`);
    return { id, accion: 'borrado' };
  }

  /** Atiende una llamada MCP a team_memory_*; regresa lo que se le manda al modelo (JSON). */
  function call(name, args, who = {}) {
    const a = args && typeof args === 'object' ? args : {};
    if (name === 'team_memory_search') {
      const memorias = search(a.query, who);
      return memorias.length
        ? { status: 'ok', memorias }
        : { status: 'ok', memorias, mensaje: 'No hay memorias parecidas; resuélvelo normalmente.' };
    }
    if (name === 'team_memory_save') return { status: 'ok', ...save(a, who) };
    if (name === 'team_memory_forget') return { status: 'ok', ...forget(a.id, who) };
    throw fail(`Herramienta desconocida: ${name}`);
  }

  return { search, save, forget, call, close: () => db.close() };
}

// ---------- Definiciones MCP (no van en tools.json: ese se regenera desde cebasicapi-node) ----------

const TOOLS = [
  {
    name: 'team_memory_search',
    description:
      'Busca en la memoria del equipo cómo se resolvieron antes preguntas o reportes parecidos: qué herramientas, ' +
      'argumentos y SQL se usaron y qué aclaró o corrigió el usuario. Llámala antes de consultar datos para una ' +
      'pregunta de negocio o un reporte. Escribe la pregunta con tus palabras y agrega sinónimos (ej. "ventas ' +
      'vendidos piezas celulares Samsung semana sucursal"). Devuelve hasta 5 memorias con id, pregunta, ' +
      'palabras_clave, pasos, notas, usos y fecha. Úsalas como guía ajustando fechas, sucursal y demás variables; ' +
      'si ninguna aplica, ignóralas.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'La pregunta con tus palabras, más sinónimos y palabras relacionadas.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_memory_save',
    description:
      'Guarda en la memoria del equipo CÓMO se resolvió una pregunta o un reporte, para que un compañero con una ' +
      'pregunta parecida lo resuelva igual. Úsala después de responder algo que necesitó varias herramientas, SQL ' +
      'o una corrección del usuario, y el resultado fue correcto. Si usaste o mejoraste una memoria de ' +
      'team_memory_search, pasa su id para actualizarla en vez de crear otra. Guarda solo el método: NUNCA ' +
      'resultados, montos, nombres, teléfonos, correos, IMEIs ni datos de clientes; usa variables como ' +
      '{fecha_inicio}, {fecha_fin}, {sucursal}, {modelo} o {imei}.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'integer',
          description: 'Id de la memoria que usaste o mejoraste (de team_memory_search). Omítelo si es nueva.',
        },
        question: {
          type: 'string',
          description:
            'La pregunta generalizada, sin nombres de clientes ni datos concretos ' +
            '(ej. "¿Cuántas piezas de {modelo} vendió {sucursal} en la semana?"). Máx. 300 caracteres.',
        },
        keywords: {
          type: 'string',
          description:
            'Sinónimos y palabras relacionadas que otro usuario podría usar, separadas por comas ' +
            '(ej. "ventas, vendidos, piezas, celulares, samsung, semana"). Máx. 300 caracteres.',
        },
        steps: {
          type: 'string',
          description:
            'Cómo se resolvió: herramientas en orden con sus argumentos, usando variables como {fecha_inicio}, ' +
            '{sucursal} o {imei}, y el SQL si hubo. Sin resultados. Máx. 4000 caracteres.',
        },
        notes: {
          type: 'string',
          description: 'Aclaraciones y correcciones del usuario que hay que respetar la próxima vez. Máx. 1500 caracteres.',
        },
      },
      required: ['question', 'keywords', 'steps'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_memory_forget',
    description:
      'Solo administradores. Borra una memoria del equipo que está mal o ya no sirve (id de team_memory_search). ' +
      'Si solo hay que corregirla, mejor actualízala con team_memory_save y su id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', description: 'Id de la memoria a borrar.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

module.exports = { openMemory, TOOLS, TOOL_NAMES, buildMatch, sanitize, normalizeQuestion };
