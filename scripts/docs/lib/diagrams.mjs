// Diagram folders: every directory holding src/TYPES.txt, paired JSON + HTML, cited sources, index page.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TYPES, render, resolveArchify } from './archify.mjs';

const f = (file, rule, detail) => ({ file, rule, detail });

export function parseTypes(text) {
  const entries = [];
  const bad = [];
  (text ?? '').split('\n').forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) return;
    const [name, type, ...extra] = line.split(/\s+/);
    if (!type || extra.length || !TYPES.includes(type)) bad.push({ line: i + 1, text: line });
    else entries.push({ name, type });
  });
  return { entries, bad };
}

// [{ folder, types: [{name,type}], bad, jsons: [name], htmls: [name] }] for each src/TYPES.txt in ctx.files.
export function diagramFolders(ctx) {
  const out = [];
  for (const t of ctx.files.filter((p) => p === 'src/TYPES.txt' || p.endsWith('/src/TYPES.txt'))) {
    const folder = path.posix.dirname(path.posix.dirname(t));
    const prefix = folder === '.' ? '' : `${folder}/`;
    const { entries, bad } = parseTypes(ctx.read(t));
    const jsons = ctx.files.filter((p) => p.startsWith(`${prefix}src/`) && p.endsWith('.json') && !p.slice(prefix.length + 4).includes('/')).map((p) => path.posix.basename(p, '.json'));
    const htmls = ctx.files
      .filter((p) => p.startsWith(prefix) && p.endsWith('.html') && !p.slice(prefix.length).includes('/') && p !== `${prefix}index.html`)
      .map((p) => path.posix.basename(p, '.html'));
    out.push({ folder: folder === '.' ? '' : folder, prefix, typesFile: t, types: entries, bad, jsons, htmls });
  }
  return out.sort((a, b) => a.folder.localeCompare(b.folder));
}

// Every `sources[].path` anywhere in a parsed diagram.
export function collectSources(node, acc = new Set()) {
  if (Array.isArray(node)) node.forEach((n) => collectSources(n, acc));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'sources' && Array.isArray(v)) for (const s of v) if (s && typeof s.path === 'string' && s.path) acc.add(s.path);
      collectSources(v, acc);
    }
  }
  return acc;
}

export function parseJson(ctx, p) {
  try {
    return { data: JSON.parse(ctx.read(p) ?? ''), error: null };
  } catch (e) {
    return { data: null, error: e.message };
  }
}

function gitq(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return { status: r.status, out: (r.stdout ?? '').trim() };
}

export function diagramPairs(ctx) {
  const out = [];
  for (const d of diagramFolders(ctx)) {
    for (const b of d.bad) out.push(f(d.typesFile, 'diagram-pairs', `line ${b.line}: "${b.text}" is not "<name> <${TYPES.join('|')}>"`));
    const typed = new Set(d.types.map((e) => e.name));
    for (const e of d.types) {
      if (!d.jsons.includes(e.name)) out.push(f(d.typesFile, 'diagram-pairs', `${e.name} is listed but ${d.prefix}src/${e.name}.json is missing`));
    }
    for (const n of d.jsons) {
      if (!typed.has(n)) out.push(f(`${d.prefix}src/${n}.json`, 'diagram-pairs', `missing from ${d.typesFile}`));
      if (!d.htmls.includes(n)) out.push(f(`${d.prefix}src/${n}.json`, 'diagram-pairs', `no ${d.prefix}${n}.html (run node scripts/docs/diagram.mjs finalize)`));
    }
    for (const n of d.htmls) if (!d.jsons.includes(n)) out.push(f(`${d.prefix}${n}.html`, 'diagram-pairs', `no ${d.prefix}src/${n}.json (HTML is generated, never hand-written)`));
  }
  return out;
}

export function getArchify(ctx) {
  ctx._archify ??= resolveArchify(ctx.archify);
  return ctx._archify;
}

export function diagramRender(ctx) {
  const out = [];
  const folders = diagramFolders(ctx);
  if (!folders.some((d) => d.types.length)) return out;
  const archify = getArchify(ctx);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-render-'));
  try {
    for (const d of folders) {
      for (const { name, type } of d.types) {
        const json = `${d.prefix}src/${name}.json`;
        const html = `${d.prefix}${name}.html`;
        if (!ctx.exists(json) || !ctx.exists(html)) continue; // diagram-pairs reports it
        const tmp = path.join(dir, `${out.length}-${name}.html`);
        const r = render(type, path.join(ctx.root, json), tmp, ctx.root, archify);
        if (r.status !== 0 || !fs.existsSync(tmp)) {
          out.push(f(json, 'diagram-render', `archify render failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`));
          continue;
        }
        if (!fs.readFileSync(tmp).equals(fs.readFileSync(path.join(ctx.root, html)))) {
          out.push(f(html, 'diagram-render', `differs from a fresh render of ${json} (re-run node scripts/docs/diagram.mjs finalize ${json}; never edit the HTML)`));
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

// [{ file, data, sources:Set, revision }] for every parsable diagram JSON of the typed folders.
function loaded(ctx) {
  const list = [];
  for (const d of diagramFolders(ctx)) {
    for (const n of d.jsons) {
      const file = `${d.prefix}src/${n}.json`;
      const { data, error } = parseJson(ctx, file);
      list.push({ file, data, error, sources: data ? collectSources(data) : new Set(), revision: data?.meta?.repository?.revision });
    }
  }
  return list;
}

const isAncestor = (root, rev) => spawnSync('git', ['merge-base', '--is-ancestor', rev, 'HEAD'], { cwd: root }).status === 0;

export function diagramSources(ctx) {
  const out = [];
  for (const d of loaded(ctx)) {
    if (d.error) {
      out.push(f(d.file, 'diagram-sources', `not valid JSON: ${d.error}`));
      continue;
    }
    if (typeof d.revision !== 'string' || !/^[0-9a-f]{40}$/.test(d.revision)) out.push(f(d.file, 'diagram-sources', 'meta.repository.revision must be 40 hex characters (run node scripts/docs/diagram.mjs stamp)'));
    else if (!isAncestor(ctx.root, d.revision)) out.push(f(d.file, 'diagram-sources', `revision ${d.revision.slice(0, 12)} is not an ancestor of HEAD`));
    if (d.sources.size === 0) out.push(f(d.file, 'diagram-sources', 'no sources: cite at least one file in sources[].path'));
    for (const p of [...d.sources].sort()) if (!ctx.exists(p)) out.push(f(d.file, 'diagram-sources', `cited source ${p} does not exist at HEAD`));
  }
  return out;
}

export function diagramStale(ctx) {
  const out = [];
  const head = gitq(ctx.root, ['log', '-1', '--format=%ct', 'HEAD']);
  if (head.status !== 0 || !head.out) return out;
  const headTime = Number(head.out);
  for (const d of loaded(ctx)) {
    if (!/^[0-9a-f]{40}$/.test(d.revision ?? '') || !isAncestor(ctx.root, d.revision)) continue; // diagram-sources reports it
    let worst = null;
    for (const p of [...d.sources].sort()) {
      const log = gitq(ctx.root, ['log', '--format=%h %ct', `${d.revision}..HEAD`, '--', p]);
      const last = log.out.split('\n').filter(Boolean).pop(); // oldest first-change after the revision
      if (!last) continue;
      const [sha, ct] = last.split(' ');
      const age = Math.floor((headTime - Number(ct)) / 86400);
      if (headTime - Number(ct) > ctx.staleDays * 86400 && (!worst || age > worst.age)) worst = { p, sha, age };
    }
    if (worst) out.push(f(d.file, 'diagram-stale', `source ${worst.p} changed in ${worst.sha}, ${worst.age} day(s) before HEAD (limit ${ctx.staleDays}); redraw or re-verify and re-stamp`));
  }
  return out;
}

// apps/docs is the documentation site itself (it renders the atlas), and packages/docs-review is its review widget: neither is a
// component of the platform the atlas describes.
const ATLAS_EXEMPT = new Set([
  'apps/docs',
  'packages/docs-review',
]);

export function atlasCoverage(ctx) {
  const l3 = loaded(ctx).filter((d) => /(^|\/)docs\/architecture\/atlas\/src\/l3-[^/]*\.json$/.test(d.file));
  if (ctx.profile !== 'platform' || l3.length === 0) return [];
  const cited = [...new Set(l3.flatMap((d) => [...d.sources]))];
  const dirs = new Set();
  for (const p of ctx.files) {
    const s = p.split('/');
    if (s[0] === 'apps' && s[1] === 'server' && s[2] === 'src' && s[3] === 'modules' && s.length > 5) dirs.add(s.slice(0, 5).join('/'));
    if ((s[0] === 'apps' || s[0] === 'packages') && s.length > 2) dirs.add(s.slice(0, 2).join('/'));
  }
  return [...dirs]
    .sort()
    .filter((dir) => !ATLAS_EXEMPT.has(dir) && !cited.some((c) => c === dir || c.startsWith(`${dir}/`)))
    .map((dir) => f(dir, 'atlas-coverage', 'not cited by any docs/architecture/atlas/src/l3-*.json'));
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const LEVELS = { 1: 'Level 1: context', 2: 'Level 2: containers', 3: 'Level 3: components', 4: 'Level 4: flows' };

// entries: [{ name, type, title, subtitle }] in TYPES.txt order. Pure: same input, same bytes.
export function renderIndex(entries) {
  const groups = new Map();
  for (const e of entries) {
    const m = /^l([1-4])-/.exec(e.name);
    const key = m ? m[1] : '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const keys = [...groups.keys()].sort();
  const sections = keys.map((k) => {
    const heading = keys.length > 1 || k ? `<h2>${esc(k ? LEVELS[k] : 'Other')}</h2>` : '';
    const items = groups.get(k).map((e) => `<li><a href="${esc(e.name)}.html"><strong>${esc(e.title || e.name)}</strong></a> <span class="type">${esc(e.type)}</span>${e.subtitle ? `<p>${esc(e.subtitle)}</p>` : ''}</li>`);
    return `${heading}<ul>\n${items.join('\n')}\n</ul>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Diagrams</title>
<style>
:root { --bg: #ffffff; --fg: #1a1d21; --muted: #5b6470; --accent: #2a5bd7; --line: #d9dde3; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171a; --fg: #e6e8eb; --muted: #9aa3ad; --accent: #7aa2ff; --line: #2c3239; } }
body { margin: 0 auto; max-width: 52rem; padding: 2rem 1rem; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
h1 { margin-top: 0; }
h2 { border-bottom: 1px solid var(--line); padding-bottom: .25rem; }
ul { list-style: none; padding: 0; }
li { margin: .75rem 0; }
a { color: var(--accent); }
p { margin: .1rem 0 0; color: var(--muted); }
.type { color: var(--muted); font-size: .85em; border: 1px solid var(--line); border-radius: 4px; padding: 0 .35em; margin-left: .35em; }
</style>
</head>
<body>
<h1>Diagrams</h1>
${sections.join('\n')}
</body>
</html>
`;
}

export function indexEntries(types, readJson) {
  return types.map(({ name, type }) => {
    const meta = readJson(name)?.meta ?? {};
    return { name, type, title: meta.title, subtitle: meta.subtitle };
  });
}

export function indexRule(ctx) {
  const out = [];
  for (const d of diagramFolders(ctx)) {
    if (!d.types.length) continue;
    const entries = indexEntries(d.types, (n) => parseJson(ctx, `${d.prefix}src/${n}.json`).data);
    const file = `${d.prefix}index.html`;
    if (!ctx.exists(file)) out.push(f(file, 'index', 'missing (run node scripts/docs/index.mjs ' + (d.folder || '.') + ')'));
    else if (ctx.read(file) !== renderIndex(entries)) out.push(f(file, 'index', `out of date (run node scripts/docs/index.mjs ${d.folder || '.'})`));
  }
  return out;
}
