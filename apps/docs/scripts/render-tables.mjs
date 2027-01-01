#!/usr/bin/env node
// DOCS-T3: apps/docs/data/tables.json -> MDX under apps/docs/generated/data-model/ (git-ignored, built in CI): one page per table,
// one Mermaid erDiagram page per module, an index, the state machines and the jobs. Reads files only, so the site builds offline.
//
//   node apps/docs/scripts/render-tables.mjs [--in <tables.json>] [--out <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAFE = /^[a-z_][a-z0-9_]*$/;
const SAFE_MODULE = /^[a-z][a-z0-9_-]*$/;
const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/[{}<>]/g, (c) => `\\${c}`);
const cell = (s) => (s === null || s === undefined ? '' : `\`${String(s).replace(/`/g, "'").replace(/\|/g, '\\|')}\``);
const full = (t) => `${t.schema}.${t.name}`;
const parseRef = (ref) => /^([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\(/.exec(ref);

function check(snapshot) {
  for (const t of snapshot.tables) {
    if (!SAFE.test(t.schema) || !SAFE.test(t.name) || !SAFE_MODULE.test(t.module)) throw new Error(`unsafe table, schema or module name: ${t.schema}.${t.name} (${t.module})`);
  }
}

function tablePage(t, byFull) {
  const lines = [];
  lines.push('---', `title: ${full(t)}`, `sidebar_label: ${t.name}`, '---', '', `# ${full(t)}`, '', `Module: ${esc(t.module)}`, '', '<Review id="table:' + full(t) + '" />', '');
  lines.push('## Columns', '', '| Column | Type | Nullable | Default |', '| --- | --- | --- | --- |');
  for (const c of t.columns) lines.push(`| ${cell(c.name)} | ${cell(c.type)} | ${c.nullable ? 'yes' : 'no'} | ${cell(c.default)} |`);
  lines.push('');
  if (t.fks.length > 0) {
    lines.push('## Links', '', '| Columns | References |', '| --- | --- |');
    for (const f of [...t.fks].sort((a, b) => a.cols.join().localeCompare(b.cols.join()) || a.ref.localeCompare(b.ref))) {
      const m = parseRef(f.ref);
      const target = m ? byFull.get(`${m[1]}.${m[2]}`) : undefined;
      const shown = m ? `${m[1]}.${m[2]}` : f.ref;
      const rest = m ? f.ref.slice(`${m[1]}.${m[2]}`.length) : '';
      const link = target ? `[${shown}](./${target.name}.mdx)${esc(rest)}` : esc(f.ref);
      lines.push(`| ${f.cols.map((c) => `\`${c}\``).join(', ')} | ${link} |`);
    }
    lines.push('');
  }
  if (t.indexes.length > 0) {
    lines.push('## Indexes', '', '| Index | Unique | Columns |', '| --- | --- | --- |');
    for (const i of [...t.indexes].sort((a, b) => a.name.localeCompare(b.name))) lines.push(`| ${i.name} | ${i.unique ? 'yes' : 'no'} | ${i.cols.map((c) => cell(c)).join(', ')} |`);
    lines.push('');
  }
  if (t.json.length > 0) {
    lines.push('## JSON columns', '');
    for (const j of [...t.json].sort()) lines.push(`- \`${j}\``);
    lines.push('');
  }
  return lines.join('\n');
}

function erPage(mod, tables, byFull) {
  const names = new Set(tables.map((t) => t.name));
  const lines = ['---', `title: ${mod} data model`, `sidebar_label: ${mod} ER diagram`, '---', '', `# ${mod}: ER diagram`, '', '<Review id="er:' + mod + '" />', '', '```mermaid', 'erDiagram'];
  for (const t of tables) {
    lines.push(`  ${t.name} {`);
    for (const c of t.columns) lines.push(`    ${c.type.replace(/[^A-Za-z0-9_]/g, '_')} ${c.name}`);
    lines.push('  }');
  }
  const edges = new Set();
  for (const t of tables) {
    for (const f of t.fks) {
      const m = parseRef(f.ref);
      if (!m || !byFull.has(`${m[1]}.${m[2]}`) || !names.has(m[2])) continue;
      edges.add(`  ${t.name} }o--|| ${m[2]} : "${f.cols.join(', ')}"`);
    }
  }
  lines.push(...[...edges].sort(), '```', '');
  return lines.join('\n');
}

/** Writes the pages for `snapshot` into `outDir`; returns the paths relative to it, sorted. */
export function renderTables(snapshot, outDir) {
  check(snapshot);
  const tables = [...snapshot.tables].sort((a, b) => full(a).localeCompare(full(b)));
  const byFull = new Map(tables.map((t) => [full(t), t]));
  const modules = [...new Set(tables.map((t) => t.module))].sort();
  const files = new Map();
  for (const t of tables) files.set(`data-model/${t.module}/${t.name}.mdx`, tablePage(t, byFull));
  // table pages sit in their module folder, so a link to another module's table must climb out of it
  for (const [f, text] of files) {
    const here = f.split('/')[1];
    files.set(f, text.replace(/\]\(\.\/([a-z_][a-z0-9_]*)\.mdx\)/g, (all, name) => {
      const t = tables.find((x) => x.name === name);
      return t && t.module !== here ? `](../${t.module}/${name}.mdx)` : all;
    }));
  }
  for (const m of modules) files.set(`data-model/${m}/${m}-er.mdx`, erPage(m, tables.filter((t) => t.module === m), byFull));
  const idx = ['---', 'title: Data model', 'sidebar_label: Data model', '---', '', '# Data model', '', '<Review id="data-model" />', '', 'One page per table, an ER diagram per module, the state machines and the jobs.', '', '## Modules', ''];
  for (const m of modules) {
    idx.push(`### ${m}`, '', `[ER diagram](./${m}/${m}-er.mdx)`, '');
    for (const t of tables.filter((x) => x.module === m)) idx.push(`- [${full(t)}](./${m}/${t.name}.mdx)`);
    idx.push('');
  }
  files.set('data-model/index.mdx', idx.join('\n'));
  const sm = ['---', 'title: State machines', '---', '', '# State machines', '', '<Review id="state-machines" />', '', 'Columns constrained to a fixed set of values.', '', '| Table | Column | Values |', '| --- | --- | --- |'];
  for (const s of snapshot.stateMachines ?? []) sm.push(`| ${cell(s.table)} | ${cell(s.column)} | ${s.values.map((v) => cell(v)).join(', ')} |`);
  files.set('data-model/state-machines.mdx', `${sm.join('\n')}\n`);
  const jobs = ['---', 'title: Jobs', '---', '', '# Jobs', '', '<Review id="jobs" />', '', 'Job kinds the engine registers a handler for.', '', '| Kind | Registered at |', '| --- | --- |'];
  for (const j of snapshot.jobs ?? []) jobs.push(`| ${cell(j.kind)} | ${cell(`${j.file}:${j.line}`)} |`);
  files.set('data-model/jobs.mdx', `${jobs.join('\n')}\n`);
  const written = [];
  for (const rel of [...files.keys()].sort()) {
    const target = path.join(outDir, rel);
    if (!path.resolve(target).startsWith(path.resolve(outDir) + path.sep)) throw new Error(`unsafe output path ${rel}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, files.get(rel).endsWith('\n') ? files.get(rel) : `${files.get(rel)}\n`);
    written.push(rel);
  }
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, dflt) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? path.resolve(process.argv[i + 1] ?? '') : dflt;
  };
  const input = arg('--in', path.join(here, '../data/tables.json'));
  const out = arg('--out', path.join(here, '../generated'));
  const paths = renderTables(JSON.parse(fs.readFileSync(input, 'utf8')), out);
  console.log(`rendered ${paths.length} pages into ${path.relative(process.cwd(), out)}`);
}
