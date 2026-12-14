'use strict';
// Pruebas de la memoria del equipo. Correr: node --test memory.test.js
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openMemory, TOOLS, buildMatch, sanitize } = require('./memory');

const ADMIN = { usuario: 'jefe', isAdmin: true };
const VEND = { usuario: 'vende1', isAdmin: false };
const VEND2 = { usuario: 'vende2', isAdmin: false };

let dir;
let mem;
const open = (opts = {}) => openMemory({ path: path.join(dir, 'memoria.db'), ...opts });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memoria-'));
  mem = open();
});
afterEach(() => {
  mem.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ventasA16 = {
  question: '¿Cuántas piezas de A16 vendió la sucursal en la semana?',
  keywords: 'ventas, vendidos, piezas, celulares, samsung, semana',
  steps: 'sales_report {fecha_inicio, fecha_fin, sucursal, q: "{modelo}"}',
  notes: 'La semana va de lunes a domingo.',
};

test('busca una pregunta parecida dicha con otras palabras', () => {
  const { id, accion } = mem.save(ventasA16, VEND);
  assert.equal(accion, 'creado');
  const found = mem.search('¿Cuántos Samsung vendí esta semana?', VEND);
  assert.equal(found.length, 1);
  assert.deepEqual(Object.keys(found[0]).sort(), ['actualizado', 'id', 'notas', 'palabras_clave', 'pasos', 'pregunta', 'usos'].sort());
  assert.equal(found[0].id, id);
  assert.equal(found[0].pregunta, ventasA16.question);
  assert.equal(found[0].usos, 1);
  assert.match(found[0].actualizado, /^\d{4}-\d{2}-\d{2}$/);
  // Sin autores en el resultado.
  assert.ok(!JSON.stringify(found).includes('vende1'));
  assert.deepEqual(mem.search('inventario de fundas', VEND), []);
});

test('separa admins y vendedores', () => {
  const adminMem = mem.save({ question: 'Comisiones por vendedor del mes', keywords: 'comisiones, nomina', steps: 'query_sql …' }, ADMIN);
  const vendMem = mem.save({ question: 'Comisiones de mi sucursal', keywords: 'comisiones', steps: 'commissions_report {sucursal}' }, VEND);

  // El vendedor solo ve las de vendedores; el admin ve las dos.
  assert.deepEqual(mem.search('comisiones', VEND).map((r) => r.id), [vendMem.id]);
  assert.deepEqual(mem.search('comisiones', ADMIN).map((r) => r.id).sort(), [adminMem.id, vendMem.id].sort());

  // El vendedor no puede tocar una de admins (ni saber si existe).
  assert.throws(() => mem.save({ id: adminMem.id, steps: 'otra cosa' }, VEND), /No existe la memoria .* o no la puedes modificar/);
  // Otro vendedor sí puede mejorar la de vendedores; un admin también (sigue siendo de vendedores).
  assert.equal(mem.save({ id: vendMem.id, notes: 'Incluye apartados' }, VEND2).accion, 'actualizado');
  mem.save({ id: vendMem.id, notes: 'Incluye apartados y ventas de contado' }, ADMIN);
  assert.equal(mem.search('comisiones', VEND)[0].notas, 'Incluye apartados y ventas de contado');

  // La misma pregunta en otra audiencia no se junta.
  const a = mem.save({ question: 'Comisiones de mi sucursal', steps: 'x' }, ADMIN);
  assert.equal(a.accion, 'creado');
  assert.notEqual(a.id, vendMem.id);
});

test('no duplica la misma pregunta (sin acentos, signos ni mayúsculas)', () => {
  const first = mem.save(ventasA16, VEND);
  const again = mem.save({ ...ventasA16, question: 'cuantas piezas de a16 vendio la sucursal en la semana', steps: 'pasos nuevos' }, VEND2);
  assert.deepEqual(again, { id: first.id, accion: 'actualizado' });
  const [r] = mem.search('piezas a16', VEND);
  assert.equal(r.pasos, 'pasos nuevos');
  assert.equal(r.usos, 2);
  assert.equal(mem.search('piezas', VEND).length, 1);
});

test('actualizar por id suma usos y solo cambia lo que se manda', () => {
  const { id } = mem.save(ventasA16, VEND);
  mem.save({ id, question: '', keywords: null }, VEND2);
  mem.save({ id: String(id), notes: 'Excluye devoluciones' }, VEND);
  const [r] = mem.search('piezas a16 semana', VEND);
  assert.equal(r.usos, 3);
  assert.equal(r.pregunta, ventasA16.question);
  assert.equal(r.palabras_clave, ventasA16.keywords);
  assert.equal(r.pasos, ventasA16.steps);
  assert.equal(r.notas, 'Excluye devoluciones');
  // El índice FTS sigue al día después del update.
  assert.equal(mem.search('devoluciones', VEND)[0].id, id);
  assert.throws(() => mem.save({ id: 999, steps: 'x' }, VEND), /No existe la memoria 999/);
  assert.throws(() => mem.save({ id: 'abc', steps: 'x' }, VEND), /id inválido/);
  assert.throws(() => mem.save({ id: -3, steps: 'x' }, VEND), /id inválido/);
});

test('limpia datos de clientes en todos los campos', () => {
  const { id } = mem.save(
    {
      question: 'Pagos del cliente juan.perez@gmail.com con CURP PEGJ800101HDFRRN09',
      keywords: 'pagos, 5512345678',
      steps: 'credibasic_find_customer {imei: 356789012345678}; tel 55 1234 5678 se queda',
      notes: 'curp en minúsculas: pegj800101hdfrrn09; RFC corto 12345 se queda',
    },
    VEND
  );
  const [r] = mem.search('pagos cliente', VEND);
  assert.equal(r.id, id);
  assert.equal(r.pregunta, 'Pagos del cliente {correo} con CURP {curp}');
  assert.equal(r.palabras_clave, 'pagos, {numero}');
  assert.equal(r.pasos, 'credibasic_find_customer {imei: {numero}}; tel 55 1234 5678 se queda');
  assert.equal(r.notas, 'curp en minúsculas: {curp}; RFC corto 12345 se queda');
  assert.equal(sanitize('a@b.mx 1234567890 123456789'), '{correo} {numero} 123456789');
});

test('valida obligatorios y largos', () => {
  assert.throws(() => mem.save({ steps: 'x' }, VEND), /Falta question/);
  assert.throws(() => mem.save({ question: '   ', steps: 'x' }, VEND), /Falta question/);
  assert.throws(() => mem.save({ question: 'x' }, VEND), /Falta steps/);
  assert.throws(() => mem.save({ question: '¿?', steps: 'x' }, VEND), /debe tener palabras/);
  assert.throws(() => mem.save({ question: 'a'.repeat(301), steps: 'x' }, VEND), /question es demasiado largo: 301 caracteres \(máx\. 300\)/);
  assert.throws(() => mem.save({ question: 'q', keywords: 'k'.repeat(301), steps: 'x' }, VEND), /keywords es demasiado largo/);
  assert.throws(() => mem.save({ question: 'q', steps: 's'.repeat(4001) }, VEND), /steps es demasiado largo/);
  assert.throws(() => mem.save({ question: 'q', steps: 's', notes: 'n'.repeat(1501) }, VEND), /notes es demasiado largo/);
  assert.throws(() => mem.save({ question: 'q', steps: { a: 1 } }, VEND), /steps debe ser texto/);
  // Justo en el límite sí entra; los espacios de las orillas no cuentan.
  assert.equal(mem.save({ question: `  ${'a'.repeat(300)}  `, keywords: ['uno', 'dos'], steps: 's'.repeat(4000) }, VEND).accion, 'creado');
  assert.equal(mem.search('aaaaa', VEND)[0].palabras_clave, 'uno, dos');
  assert.throws(() => mem.search('', VEND), /Falta query/);
  assert.throws(() => mem.search(undefined, VEND), /Falta query/);
});

test('texto hostil no rompe la sintaxis de FTS5', () => {
  mem.save(ventasA16, VEND);
  const hostiles = [
    '"', '""', "'", '(', ')', '*', '-', '^', ':', '"ventas', 'ventas"*', 'NEAR(ventas semana)', 'ventas NEAR semana',
    'ventas AND OR NOT', '-ventas', 'question:ventas', '(((ventas', 'ventas) OR (', '{fecha}', '\\', '%_',
    'a'.repeat(5000), '¿?¡!', '🙂📱 samsung', 'ventas -- ; DROP TABLE memories',
  ];
  for (const h of hostiles) assert.doesNotThrow(() => mem.search(h, ADMIN), `query: ${h.slice(0, 40)}`);
  assert.equal(mem.search('NEAR(ventas semana)', VEND).length, 1);
  assert.equal(mem.search('ventas -- ; DROP TABLE memories', VEND).length, 1);
  assert.equal(buildMatch('¿Cuántos Samsung vendí esta semana?'), '"samsu"* OR "vendi"* OR "seman"*');
  assert.equal(buildMatch('que de la ¿? *'), '');
});

test('borrar es solo para admins', () => {
  const { id } = mem.save(ventasA16, VEND);
  assert.throws(() => mem.forget(id, VEND), /Solo un administrador/);
  assert.deepEqual(mem.forget(id, ADMIN), { id, accion: 'borrado' });
  assert.deepEqual(mem.search('piezas', ADMIN), []);
  assert.throws(() => mem.forget(id, ADMIN), /No existe la memoria/);
  assert.throws(() => mem.forget(undefined, ADMIN), /Falta id/);
});

test('tope de memorias por audiencia', () => {
  mem.close();
  mem = open({ cap: 2 });
  mem.save({ question: 'uno', steps: 'x' }, VEND);
  mem.save({ question: 'dos', steps: 'x' }, VEND);
  assert.throws(() => mem.save({ question: 'tres', steps: 'x' }, VEND), /llena \(2 memorias\)/);
  // Actualizar sí se puede (por id o por la misma pregunta), y la otra audiencia tiene su propio tope.
  assert.equal(mem.save({ question: 'Uno', steps: 'y' }, VEND).accion, 'actualizado');
  assert.equal(mem.save({ question: 'tres', steps: 'x' }, ADMIN).accion, 'creado');
});

test('persiste entre aperturas y call() arma la respuesta MCP', () => {
  const r = mem.call('team_memory_save', ventasA16, VEND);
  assert.deepEqual(r, { status: 'ok', id: r.id, accion: 'creado' });
  mem.close();
  mem = open();
  const s = mem.call('team_memory_search', { query: 'samsung vendidos' }, VEND);
  assert.equal(s.status, 'ok');
  assert.equal(s.memorias[0].id, r.id);
  assert.match(mem.call('team_memory_search', { query: 'fundas' }, VEND).mensaje, /No hay memorias parecidas/);
  assert.throws(() => mem.call('team_memory_forget', { id: r.id }, VEND), /Solo un administrador/);
  assert.deepEqual(mem.call('team_memory_forget', { id: r.id }, ADMIN), { status: 'ok', id: r.id, accion: 'borrado' });
  assert.throws(() => mem.call('otra', {}, ADMIN), /desconocida/);
  const err = (() => {
    try {
      mem.call('team_memory_save', { steps: 'x' }, VEND);
    } catch (e) {
      return e;
    }
  })();
  assert.equal(err.expose, true);
});

test('definiciones de herramientas', () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ['team_memory_search', 'team_memory_save', 'team_memory_forget']);
  for (const t of TOOLS) {
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.description.length > 50);
  }
  assert.deepEqual(TOOLS[1].inputSchema.required, ['question', 'keywords', 'steps']);
});
