'use strict';
// Regenera tools.json desde el agente de cebasicwork (cebasicapi-node).
// Uso: node sync-tools.js ~/Desktop/Projects/traspasos/cebasicapi-node [git-ref]
// Lee src/services/agentTools.js de ese ref (por defecto origin/main) sin ejecutar el servidor.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repo = path.resolve(process.argv[2] || '.');
const ref = process.argv[3] || 'origin/main';
const show = (f) => execFileSync('git', ['-C', repo, 'show', `${ref}:${f}`], { encoding: 'utf8' });
const src = show('src/services/agentTools.js');
const num = (file, name) => Number(show(file).match(new RegExp(`const ${name} = (\\d+)`))[1]);
const a = src.indexOf('const TOOL_DEFINITIONS = [');
const b = src.indexOf('\n];', a) + 3;
// buildSchemaHint (esquema de tablas para query_sql) se toma del checkout actual del repo.
const { buildSchemaHint } = require(path.join(repo, 'src/services/agentSchemaHint'));
const ctx = {
  MAX_ROWS: num('src/services/agentScope.js', 'MAX_ROWS'),
  MAX_EXPORT_ROWS: num('src/services/agentScope.js', 'MAX_EXPORT_ROWS'),
  PREVIEW_ROWS: num('src/services/agentDatasets.js', 'PREVIEW_ROWS'),
  buildSchemaHint,
};
const defs = vm.runInNewContext(`(${src.slice(a, b).replace('const TOOL_DEFINITIONS = ', '').replace(/;\s*$/, '')})`, ctx);
// Fuera: las que solo tienen sentido dentro del chat de cebasicwork.
const SKIP = new Set(['publish_report', 'read_attached_file', 'export_report']);
const tools = defs
  .filter((d) => !SKIP.has(d.name))
  .map((d) => ({ name: d.name, description: d.description, inputSchema: d.parameters }));
fs.writeFileSync(path.join(__dirname, 'tools.json'), `${JSON.stringify(tools, null, 2)}\n`);
console.log(`tools.json: ${tools.map((t) => t.name).join(', ')}`);
