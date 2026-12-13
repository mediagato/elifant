#!/usr/bin/env node
'use strict';
// The route table of daemon/README.md, GENERATED from the `routes` arrays the route modules export (src/http/routes/*.js), so the
// README cannot say a route that the code does not serve, or miss one it does. A face's own routes (createDaemon `routes`) are not
// in it: they belong to the face.
//
//   node scripts/route-table.js                 print the table
//   node scripts/route-table.js --write <file>  put it between the `<!-- routes:begin -->` and `<!-- routes:end -->` lines of <file>
//   node scripts/route-table.js --check <file>  exit 1 when <file>'s table differs from the generated one
//
// Needs the kernel installed (the route modules require it), as the daemon does.
//
// Copyright (c) 2026 Steve Kingsley <steve@mediagato.com>
const fs = require('node:fs');
const path = require('node:path');

const ROUTES_DIR = path.join(__dirname, '..', 'src', 'http', 'routes');
const BEGIN = '<!-- routes:begin -->';
const END = '<!-- routes:end -->';

// Every route module, in file-name order. Returns [{ file, routes }].
function loadModules() {
  return fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js') && f !== 'index.js').sort()
    .map((f) => ({ file: f, routes: require(path.join(ROUTES_DIR, f)).routes }));
}

// The markdown table for [{ file, routes }]. A module that exports no `routes` array is an error: it would be served and not listed.
function table(modules) {
  const rows = [];
  for (const { file, routes } of modules) {
    if (!Array.isArray(routes)) throw new Error(`${file} does not export a routes array`);
    for (const r of routes) rows.push(`| ${r.method} | \`${r.path}\` | ${file} |`);
  }
  return ['| Method | Path | Served by |', '|---|---|---|', ...rows].join('\n');
}

// What README text holds between the two marker lines, or null when a marker is missing.
function tableIn(text) {
  const a = text.indexOf(BEGIN);
  const b = text.indexOf(END);
  if (a < 0 || b < a) return null;
  return text.slice(a + BEGIN.length, b).trim();
}

function replaceTable(text, newTable) {
  const a = text.indexOf(BEGIN);
  const b = text.indexOf(END);
  if (a < 0 || b < a) throw new Error(`the file needs a ${BEGIN} line and a ${END} line`);
  return `${text.slice(0, a + BEGIN.length)}\n${newTable}\n${text.slice(b)}`;
}

module.exports = { loadModules, table, tableIn, replaceTable, BEGIN, END };

if (require.main === module) {
  const [mode, file] = process.argv.slice(2);
  const generated = table(loadModules());
  if (!mode) { console.log(generated); process.exit(0); }
  if (!file || (mode !== '--write' && mode !== '--check')) { console.error('usage: route-table.js [--write|--check <file>]'); process.exit(2); }
  const text = fs.readFileSync(file, 'utf8');
  if (mode === '--write') { fs.writeFileSync(file, replaceTable(text, generated)); console.log(`route-table: wrote ${generated.split('\n').length - 2} routes into ${file}`); process.exit(0); }
  const held = tableIn(text);
  if (held === null) { console.error(`route-table: ${file} has no ${BEGIN} / ${END} lines`); process.exit(1); }
  if (held !== generated) { console.error(`route-table: the table in ${file} differs from the generated one; run: node scripts/route-table.js --write ${file}`); process.exit(1); }
  console.log(`route-table: ${file} matches the code`);
}
