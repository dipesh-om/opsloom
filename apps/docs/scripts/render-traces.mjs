#!/usr/bin/env node
// DOCS-T7: apps/docs/data/traces.json (the analyser model, T6) + apps/docs/data/tables.json (T3) -> MDX under
// apps/docs/generated/architecture/ (git-ignored, built in CI). Reads files only, so the site builds offline.
//
//   node apps/docs/scripts/render-traces.mjs [--traces <traces.json>] [--tables <tables.json>] [--out <dir>]
//
// Pages (all paths relative to the out dir):
//   index.mdx, system.mdx (level 1), services.mdx (level 2), apps-and-packages.mdx (level 3): link to the atlas pages;
//   matrices/<module>.mdx: the level 2 matrices of one module (service x table, service x service);
//   flows/index.mdx and flows/{routes,jobs}/<module>/<slug>.mdx: level 4, one page per route and per async entry.
//
// Matrix granularity: one page per module (services.module), rows are that module's services. The full grid (about 300
// services by about 70 tables, and 300 by 300 for calls) is too wide to read or to build, so columns are only the tables
// the module's services touch and only the services they call. Cells with nothing in them are left empty and carry no Review.
//
// Ledger tables (money path): a table is a ledger table when its name starts with `ledger_` or tables.json puts it in the
// `ledger` module. A flow gets a "Money path" block when its call closure writes one.
//
// Engine effects: the engine handlers registered with registerEngineHandler are jobs (kind 'engine') and sit with the other job pages.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ATLAS_URL = '/docs/architecture/atlas';
const DEFAULT_ATLAS_DIR = path.join(here, '../../../docs/architecture/atlas');
const MAX_SEQ_CALLS = 15;
const MAX_SEQ_DATA = 10;
const MAX_CELL_LINKS = 3;

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const safeId = (s) => String(s).replace(/[^A-Za-z0-9_.:/-]/g, '_');
/** Inline code span: safe in MDX whatever the text holds (braces, angle brackets, pipes). */
const code = (s) => `\`${String(s).replace(/`/g, "'").replace(/\|/g, '\\|').replace(/\n/g, ' ')}\``;
const klass = (node) => node.split('.')[0];
const methodOf = (node) => node.split('.').slice(1).join('.');
const at = (x) => `${x.file}:${x.line}`;
const review = (id) => `<Review id="${safeId(id)}" />`;
const front = (title, label) => ['---', `title: ${JSON.stringify(title)}`, `sidebar_label: ${JSON.stringify(label ?? title)}`, '---', ''];
const moduleOfFile = (file) => slugify(/modules\/([^/]+)\//.exec(String(file).replace(/\\/g, '/'))?.[1] ?? '') || 'core';
const moduleOfService = (s) => slugify(String(s.module ?? '').replace(/Module$/, '')) || 'core';
const mermaidText = (s) => String(s).replace(/[^A-Za-z0-9_.:/ -]/g, ' ').replace(/\s+/g, ' ').trim() || '-';

/** Unique slugs: the first (in sorted order) keeps the plain slug, later clashes get -2, -3. */
function uniqueSlugger() {
  const seen = new Map();
  return (base) => {
    const b = slugify(base) || 'flow';
    const n = (seen.get(b) ?? 0) + 1;
    seen.set(b, n);
    return n === 1 ? b : `${b}-${n}`;
  };
}

function buildIndexes(model) {
  const edgesFrom = new Map();
  for (const c of model.calls) {
    if (!edgesFrom.has(c.from)) edgesFrom.set(c.from, []);
    edgesFrom.get(c.from).push(c);
  }
  const accessAt = new Map();
  for (const a of model.tableAccess) {
    if (!accessAt.has(a.at)) accessAt.set(a.at, []);
    accessAt.get(a.at).push(a);
  }
  const asyncAt = new Map();
  for (const a of model.async) {
    if (!asyncAt.has(a.at)) asyncAt.set(a.at, []);
    asyncAt.get(a.at).push(a);
  }
  // an engine handler registered as `this` is the whole class: one edge from the class to each of its methods, at the registration site
  const known = new Set([...model.calls.flatMap((c) => [c.from, c.to]), ...model.tableAccess.map((a) => a.at), ...model.async.map((a) => a.at)]);
  // (kept apart from edgesFrom: an edge from a bare class would otherwise apply to every method of it, in every flow)
  const entryEdges = new Map();
  for (const a of model.async) {
    if (a.kind !== 'engine' || a.at.includes('.') || entryEdges.has(a.at)) continue;
    entryEdges.set(a.at, [...known].filter((k) => k.startsWith(`${a.at}.`)).sort().map((m) => ({ from: a.at, to: m, file: a.file, line: a.line })));
  }
  // an edge, access or async site recorded on a bare class applies to every method of it
  const pick = (map, node) => [...(map.get(node) ?? []), ...(node.includes('.') ? (map.get(klass(node)) ?? []) : [])];
  return { edgesFrom, accessAt, asyncAt, pick, entryEdges };
}

/** L5: async sites in the closure, minus the entry itself and minus handler registrations (scheduler, engine), which are not effects of the flow. */
const afterCommit = (w, flow) => w.asyncs.filter((a) => !(a.file === flow.file && a.line === flow.line) && a.kind !== 'scheduler' && a.kind !== 'engine');

/** Breadth-first walk of the call edges from `entry`. */
function walk(entry, idx) {
  const depth = new Map([[entry, 0]]);
  const parent = new Map();
  const via = new Map();
  const edges = [];
  const queue = [entry];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    for (const e of [...idx.pick(idx.edgesFrom, n), ...(n === entry ? (idx.entryEdges.get(n) ?? []) : [])]) {
      edges.push(e);
      if (depth.has(e.to)) continue;
      depth.set(e.to, depth.get(n) + 1);
      parent.set(e.to, n);
      via.set(e.to, e);
      queue.push(e.to);
    }
  }
  const nodes = queue;
  const seenData = new Set();
  const data = [];
  const asyncs = [];
  const seenAsync = new Set();
  for (const n of nodes) {
    for (const a of idx.pick(idx.accessAt, n)) {
      const k = `${a.at}|${a.table}|${a.op}|${a.file}|${a.line}`;
      if (!seenData.has(k)) { seenData.add(k); data.push({ ...a, node: n }); }
    }
    for (const a of idx.pick(idx.asyncAt, n)) {
      const k = `${a.at}|${a.kind}|${a.name}|${a.file}|${a.line}`;
      if (!seenAsync.has(k)) { seenAsync.add(k); asyncs.push(a); }
    }
  }
  data.sort((a, b) => cmp(a.table, b.table) || cmp(a.op, b.op) || cmp(a.file, b.file) || a.line - b.line);
  asyncs.sort((a, b) => cmp(a.kind, b.kind) || cmp(a.name, b.name) || cmp(a.file, b.file) || a.line - b.line);
  const l2 = nodes.filter((n) => depth.get(n) === 1);
  const l3 = nodes.filter((n) => depth.get(n) >= 2);
  return { depth, parent, via, edges, nodes, l2, l3, data, asyncs };
}

function chainTo(w, entry, node) {
  const chain = [node];
  while (w.parent.has(chain[0])) chain.unshift(w.parent.get(chain[0]));
  if (chain[0] !== entry) chain.unshift(entry);
  return chain;
}

function sequence(flow, w) {
  const msgs = [];
  const entryClass = klass(flow.entryNode);
  msgs.push(['Client', entryClass, '->>', flow.callLabel]);
  const calls = w.nodes.slice(1).map((n) => w.via.get(n));
  const shown = calls.slice(0, MAX_SEQ_CALLS);
  for (const e of shown) msgs.push([klass(e.from), klass(e.to), '->>', methodOf(e.to) || e.to]);
  const data = w.data.slice(0, MAX_SEQ_DATA);
  for (const d of data) msgs.push([klass(d.node), 'Database', '->>', `${d.op === 'write' ? 'write' : 'read'} ${d.table === '<dynamic>' ? 'dynamic table' : d.table}`]);
  const after = afterCommit(w, flow);
  for (const a of after.slice(0, MAX_SEQ_DATA)) msgs.push([klass(a.at), 'Queue', '-->>', `${a.kind} ${a.name === '<dynamic>' ? 'dynamic' : a.name}`]);
  const ids = new Map();
  const order = [];
  for (const [f, t] of msgs) for (const p of [f, t]) if (!ids.has(p)) { ids.set(p, `P${ids.size}`); order.push(p); }
  const lines = ['```mermaid', 'sequenceDiagram'];
  for (const p of order) lines.push(`  participant ${ids.get(p)} as ${mermaidText(p)}`);
  for (const [f, t, arrow, text] of msgs) lines.push(`  ${ids.get(f)}${arrow}${ids.get(t)}: ${mermaidText(text)}`);
  lines.push('```');
  const cut = calls.length > shown.length || w.data.length > data.length || after.length > MAX_SEQ_DATA;
  if (cut) lines.push('', `The diagram shows the first calls only (${calls.length} calls, ${w.data.length} table accesses, ${after.length} after-commit sites in all); the layers above list everything.`);
  return lines;
}

function flowPage(flow, w, ctx) {
  const { ledger, tableLink } = ctx;
  const L = [...front(flow.title, flow.label), `# ${code(flow.heading)}`, '', review(`flow:${flow.kind}:${flow.mod}/${flow.slug}`), '', `Module folder: ${code(flow.mod)}. Kind: ${flow.kindLabel}.`, ''];
  const layer = (name, lines) => L.push(`## ${name}`, '', ...(lines.length > 0 ? lines : ['none']), '');
  layer('L0 Entry', [`- ${flow.entryText} - ${code(`${flow.file}:${flow.line}`)}`]);
  layer('L1 Gate', flow.gate);
  layer('L2 Service', w.l2.map((n) => `- ${code(n)} - called at ${code(at(w.via.get(n)))}${serviceFile(ctx, n)}`));
  layer('L3 Internal calls', w.l3.map((n) => `- ${code(n)} - called from ${code(w.parent.get(n))} at ${code(at(w.via.get(n)))}${serviceFile(ctx, n)}`));
  layer('L4 Data', w.data.map((d) => `- ${tableLink(d.table)} (${d.op === 'write' ? 'write' : 'read'}) in ${code(d.at)} - ${code(at(d))}`));
  const after = afterCommit(w, flow);
  layer('L5 After commit', after.map((a) => `- ${a.kind} ${code(a.name === '<dynamic>' ? '(dynamic name)' : a.name)} from ${code(a.at)} - ${code(at(a))}`));
  const money = w.data.filter((d) => d.op === 'write' && ledger.has(d.table));
  if (money.length > 0) {
    L.push('## Money path', '', 'This flow writes a ledger table (a table named `ledger_*`, or in the ledger module). The analyser does not extract the account, the side or the amount source: read them in the writing code at the cited line.', '');
    for (const d of money) {
      const chain = chainTo(w, flow.entryNode, d.node);
      L.push(`- ${tableLink(d.table)} written by ${code(d.at)} - ${code(at(d))}`, `  - call chain: ${chain.map((n) => code(n)).join(' calls ')}`);
    }
    L.push('');
  }
  L.push('## Sequence', '', ...sequence(flow, w), '');
  return L.join('\n');
}

const serviceFile = (ctx, node) => {
  const s = ctx.serviceByName.get(klass(node));
  return s ? `; defined in ${code(s.file)}` : '';
};

function listAtlas(opts) {
  if (opts.atlas) return [...opts.atlas].sort();
  const dir = opts.atlasDir ?? DEFAULT_ATLAS_DIR;
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^[A-Za-z0-9_.-]+\.html$/.test(f)).sort();
}
const atlasLink = (f, text) => `[${text}](${ATLAS_URL}/${f})`;
const atlasTitle = (f) => f.replace(/\.html$/, '').replace(/^l\d-/, '').replace(/-/g, ' ');

/**
 * Writes the architecture pages into `outDir`; returns the paths relative to it, sorted.
 * `opts.atlas` (file names) or `opts.atlasDir` says which atlas pages exist; default is docs/architecture/atlas.
 */
export function renderTraces(model, tables, outDir, opts = {}) {
  const idx = buildIndexes(model);
  const atlas = listAtlas(opts);
  const tableByName = new Map();
  for (const t of [...tables.tables].sort((a, b) => cmp(`${a.schema}.${a.name}`, `${b.schema}.${b.name}`))) if (!tableByName.has(t.name) || t.schema === 'public') tableByName.set(t.name, t);
  const ledger = new Set([...tableByName.values()].filter((t) => t.name.startsWith('ledger_') || t.module === 'ledger').map((t) => t.name));
  for (const a of model.tableAccess) if (a.table.startsWith('ledger_')) ledger.add(a.table);
  const tableLink = (name) => {
    const t = tableByName.get(name);
    // Docusaurus serves <module>/<module>.mdx as the folder's index route, so that page has no <name> segment
    return t && /^[a-z][a-z0-9_-]*$/.test(t.module) && /^[a-z_][a-z0-9_]*$/.test(t.name) ? `[${code(name)}](/generated/data-model/${t.module}${t.name === t.module ? '' : `/${t.name}`})` : code(name === '<dynamic>' ? '(dynamic table)' : name);
  };
  const services = [...model.services].sort((a, b) => cmp(a.name, b.name));
  const serviceByName = new Map(services.map((s) => [s.name, s]));
  const ctx = { ledger, tableLink, serviceByName };

  // ---- flows
  const flows = [];
  const routeSlug = new Map();
  // global guards (APP_GUARD providers) run before every route, in registration order; older snapshots have none
  const globalGuards = (model.globalGuardSites ?? (model.globalGuards ?? []).map((guard) => ({ guard, file: '', line: 0 }))).filter((g) => g.file);
  const routes = [...model.routes].sort((a, b) => cmp(a.method, b.method) || cmp(a.path, b.path) || cmp(a.controller, b.controller) || cmp(a.handler, b.handler) || cmp(a.file, b.file) || a.line - b.line);
  const slugR = new Map();
  for (const r of routes) {
    const mod = moduleOfFile(r.file);
    if (!slugR.has(mod)) slugR.set(mod, uniqueSlugger());
    const slug = slugR.get(mod)(`${r.method} ${r.path}`);
    const entryNode = `${r.controller}.${r.handler}`;
    flows.push({
      kind: 'route', kindLabel: 'API route', mod, slug, page: `flows/routes/${mod}/${slug}.mdx`, entryNode, file: r.file, line: r.line,
      heading: `${r.method} ${r.path}`, title: `${r.method} ${r.path}`, label: `${r.method} ${r.path}`, callLabel: `${r.method} ${r.path}`,
      entryText: code(`${r.method} ${r.path}`),
      gate: [
        // JwtGuard returns early on @Public() (jwt.guard.ts: `if (isPublic) return true`), so the note is only on that guard
        ...globalGuards.map((g) => `- Global guard: ${code(g.guard)}${g.guard === 'JwtGuard' && r.guards.some((x) => /^@Public\b/.test(x)) ? ' (skipped: the route is @Public)' : ''} - ${code(at(g))}`),
        `- Controller: ${code(entryNode)} - ${code(at(r))}`,
        ...(r.guards.length > 0 ? r.guards.map((g) => `- Route gate: ${code(g)} - ${code(at(r))}`) : [`- Route guards: none - ${code(at(r))}`]),
      ],
    });
    routeSlug.set(r, slug);
  }
  const asyncs = [...model.async].sort((a, b) => cmp(a.kind, b.kind) || cmp(a.name, b.name) || cmp(a.at, b.at) || cmp(a.file, b.file) || a.line - b.line);
  const slugJ = new Map();
  const kindText = { queue: 'queue consumer', event: 'event subscription', outbox: 'outbox enqueue', scheduler: 'scheduled job', engine: 'engine handler' };
  for (const a of asyncs) {
    const mod = moduleOfFile(a.file);
    if (!slugJ.has(mod)) slugJ.set(mod, uniqueSlugger());
    const slug = slugJ.get(mod)(`${a.kind} ${a.name === '<dynamic>' ? 'dynamic' : a.name} ${a.at}`);
    const name = a.name === '<dynamic>' ? '(dynamic name)' : a.name;
    const kl = kindText[a.kind] ?? a.kind;
    flows.push({
      kind: 'job', kindLabel: `job (${kl})`, mod, slug, page: `flows/jobs/${mod}/${slug}.mdx`, entryNode: a.at, file: a.file, line: a.line,
      heading: `${kl} ${name}`, title: `${kl} ${name}`, label: `${a.kind} ${name}`, callLabel: `${kl} ${name}`,
      entryText: `${kl} ${code(name)} registered in ${code(a.at)}`,
      gate: [],
    });
  }
  for (const f of flows) f.walk = walk(f.entryNode, idx);

  // ---- which flows touch which cell
  const tableTouch = new Map();
  const callTouch = new Map();
  const add = (map, key, f) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(f); };
  for (const f of flows) {
    for (const d of f.walk.data) add(tableTouch, `${klass(d.at)}\u0000${d.table}\u0000${d.op === 'write' ? 'W' : 'R'}`, f);
    for (const e of f.walk.edges) add(callTouch, `${klass(e.from)}\u0000${klass(e.to)}`, f);
  }
  const flowOrder = new Map(flows.map((f, i) => [f, i]));
  const cellLinks = (set, from) => {
    const list = [...(set ?? [])].sort((a, b) => flowOrder.get(a) - flowOrder.get(b));
    const rel = (f) => path.posix.relative(path.posix.dirname(from), f.page);
    const shown = list.slice(0, MAX_CELL_LINKS).map((f, i) => `[${i + 1}](${rel(f)})`);
    if (list.length > shown.length) shown.push(`[+${list.length - shown.length}](${path.posix.relative(path.posix.dirname(from), 'flows/index.mdx')})`);
    return shown.join(' ');
  };

  const files = new Map();
  const category = (dir, label, position) => files.set(`${dir}${dir ? '/' : ''}_category_.json`, `${JSON.stringify({ label, ...(position ? { position } : {}) }, null, 2)}\n`);
  category('', 'Architecture');

  // ---- matrices, one page per module
  const mods = [...new Set(services.map(moduleOfService))].sort();
  for (const mod of mods) {
    const own = services.filter((s) => moduleOfService(s) === mod);
    const page = `matrices/${mod}.mdx`;
    const ownNames = new Set(own.map((s) => s.name));
    const tcols = [...new Set(model.tableAccess.filter((a) => ownNames.has(klass(a.at)) && a.table !== '<dynamic>').map((a) => a.table))].sort();
    const ccount = new Map();
    for (const c of model.calls) if (ownNames.has(klass(c.from)) && serviceByName.has(klass(c.to)) && klass(c.from) !== klass(c.to)) { const k = `${klass(c.from)}\u0000${klass(c.to)}`; ccount.set(k, (ccount.get(k) ?? 0) + 1); }
    const scols = [...new Set([...ccount.keys()].map((k) => k.split('\u0000')[1]))].sort();
    const L = [...front(`${mod} matrices`, `${mod}`), `# ${code(mod)}: service matrices`, '', review(`matrix:${mod}`), '',
      'Rows are the services of this module. Each filled cell links to the flows (routes and jobs) whose call chain reaches it (first three, then a link to all flows) and carries a review tag. Empty cells are left blank.', '',
      '## Service x table (R = read, W = write)', ''];
    if (tcols.length === 0) L.push('none', '');
    else {
      L.push(`| Service | ${tcols.map((t) => code(t)).join(' | ')} |`, `| --- | ${tcols.map(() => '---').join(' | ')} |`);
      for (const s of own) {
        const cells = tcols.map((t) => {
          const r = tableTouch.get(`${s.name}\u0000${t}\u0000R`);
          const wr = tableTouch.get(`${s.name}\u0000${t}\u0000W`);
          const hasR = model.tableAccess.some((a) => klass(a.at) === s.name && a.table === t && a.op === 'read');
          const hasW = model.tableAccess.some((a) => klass(a.at) === s.name && a.table === t && a.op === 'write');
          if (!hasR && !hasW) return '';
          const op = `${hasR ? 'R' : ''}${hasW ? 'W' : ''}`;
          const set = new Set([...(r ?? []), ...(wr ?? [])]);
          return `${op} ${cellLinks(set, page)} ${review(`cell:table:${s.name}/${t}`)}`.replace(/ {2,}/g, ' ');
        });
        L.push(`| ${code(s.name)} | ${cells.join(' | ')} |`);
      }
      L.push('');
    }
    L.push('## Service x service (calls; the number is the call sites)', '');
    if (scols.length === 0) L.push('none', '');
    else {
      L.push(`| Service | ${scols.map((t) => code(t)).join(' | ')} |`, `| --- | ${scols.map(() => '---').join(' | ')} |`);
      for (const s of own) {
        const cells = scols.map((t) => {
          const n = ccount.get(`${s.name}\u0000${t}`);
          if (!n) return '';
          return `${n} ${cellLinks(callTouch.get(`${s.name}\u0000${t}`), page)} ${review(`cell:call:${s.name}/${t}`)}`.replace(/ {2,}/g, ' ');
        });
        L.push(`| ${code(s.name)} | ${cells.join(' | ')} |`);
      }
      L.push('');
    }
    L.push('Accesses made outside a service (controllers, consumers, interceptors) and dynamic table names are not in the matrix; they are on the flow pages.', '');
    files.set(page, L.join('\n'));
  }
  category('matrices', 'Matrices');
  files.set('matrices/index.mdx', [...front('Service matrices', 'Service matrices'), '# Service matrices', '', review('matrices'), '',
    'One page per module: service x table (read/write) and service x service (calls). The full grid is too wide to read, so each page keeps to the tables and services its own module touches.', '',
    ...mods.map((m) => `- [${code(m)}](./${m}.mdx) - ${services.filter((s) => moduleOfService(s) === m).length} services`), ''].join('\n'));

  // ---- level 4
  for (const f of flows) files.set(f.page, flowPage(f, f.walk, ctx));
  category('flows', 'Flows (level 4)');
  category('flows/routes', 'Routes');
  category('flows/jobs', 'Jobs');
  for (const kind of ['routes', 'jobs']) for (const m of [...new Set(flows.filter((f) => f.kind === (kind === 'routes' ? 'route' : 'job')).map((f) => f.mod))].sort()) category(`flows/${kind}/${m}`, m);
  const fi = [...front('Flows (level 4)', 'Flows'), '# Flows: layer by layer', '', review('flows'), '',
    `${flows.filter((f) => f.kind === 'route').length} routes and ${flows.filter((f) => f.kind === 'job').length} jobs. Each page shows six layers (L0 Entry, L1 Gate, L2 Service, L3 Internal calls, L4 Data, L5 After commit) with the file and line of every box, a sequence diagram, and a money path block when the call chain writes a ledger table.`, ''];
  for (const [title, kind] of [['Routes', 'route'], ['Jobs', 'job']]) {
    fi.push(`## ${title}`, '');
    for (const m of [...new Set(flows.filter((f) => f.kind === kind).map((f) => f.mod))].sort()) {
      fi.push(`### ${m}`, '');
      for (const f of flows.filter((x) => x.kind === kind && x.mod === m)) fi.push(`- [${code(f.heading)}](./${f.page.slice('flows/'.length)})`);
      fi.push('');
    }
  }
  files.set('flows/index.mdx', fi.join('\n'));

  // ---- levels 1 to 3 and the index
  const level = (n) => atlas.filter((f) => f.startsWith(`l${n}-`));
  const pageFor = (file, title, intro, extra = []) => [...front(title, title), `# ${title}`, '', review(`arch:${file.replace(/\.mdx$/, '')}`), '', ...intro, '', ...extra];
  const atlasList = (n) => (level(n).length > 0 ? level(n).map((f) => `- ${atlasLink(f, atlasTitle(f))}`) : ['none']);
  files.set('system.mdx', pageFor('system.mdx', 'Level 1: system', ['The apps, the database, the queue and the connectors, as drawn in the architecture atlas.', ''], ['## Atlas pages', '', ...atlasList(1), '', ...(atlas.includes('index.html') ? [`- ${atlasLink('index.html', 'Atlas index')}`, ''] : [])].filter((x) => x !== undefined)).join('\n'));
  files.set('services.mdx', pageFor('services.mdx', 'Level 2: services', ['The containers and the deployment from the atlas, plus the generated matrices of which service reads or writes which table and which service calls which.', ''], ['## Atlas pages', '', ...atlasList(2), '', '## Matrices', '', '- [All modules](./matrices/index.mdx)', ...mods.map((m) => `- [${code(m)}](./matrices/${m}.mdx)`), ''].filter((x) => x !== undefined)).join('\n'));
  const l3 = level(3).map((f) => {
    const n = f.replace(/^l3-(server-)?/, '').replace(/\.html$/, '');
    const hits = f.startsWith('l3-server-') ? mods.filter((m) => m === n || n.split('-').includes(m)) : [];
    return `- ${atlasLink(f, atlasTitle(f))}${hits.length > 0 ? `; services: ${hits.map((m) => `[${code(m)}](./matrices/${m}.mdx)`).join(', ')}` : ''}`;
  });
  files.set('apps-and-packages.mdx', pageFor('apps-and-packages.mdx', 'Level 3: apps and packages', ['One page per app, package and server module in the atlas. Server module pages link to the matrices of the services they hold.', ''], ['## Atlas pages', '', ...(l3.length > 0 ? l3 : ['none']), ''].filter((x) => x !== undefined)).join('\n'));
  files.set('index.mdx', [...front('Architecture', 'Architecture'), '# Architecture, layer by layer', '', review('architecture'), '',
    'Four zoom levels, from the whole system down to one flow.', '',
    '1. [Level 1: system](./system.mdx)', '2. [Level 2: services](./services.mdx) (with the service matrices)', '3. [Level 3: apps and packages](./apps-and-packages.mdx)', '4. [Level 4: flows](./flows/index.mdx) (one page per route and per job)', '',
    '## Engine effects', '', 'Level 4 has one page for each queue consumer, event subscription, outbox enqueue, scheduled job (registered with the system scheduler) and engine handler (registered with `registerEngineHandler` or `registerTrackEngineHandler`). An engine handler is an engine effect: the work the workflow engine runs for a transition, such as a timer, a webhook or a row write.', ''].join('\n'));

  // ---- write
  const outRoot = path.resolve(outDir);
  for (const sub of ['flows', 'matrices']) fs.rmSync(path.join(outRoot, sub), { recursive: true, force: true });
  const written = [];
  for (const rel of [...files.keys()].sort()) {
    const target = path.resolve(outRoot, rel);
    if (!target.startsWith(outRoot + path.sep)) throw new Error(`unsafe output path ${rel}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const text = files.get(rel);
    fs.writeFileSync(target, text.endsWith('\n') ? text : `${text}\n`);
    written.push(rel);
  }
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, dflt) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? path.resolve(process.argv[i + 1] ?? '') : dflt;
  };
  const traces = arg('--traces', path.join(here, '../data/traces.json'));
  const tablesFile = arg('--tables', path.join(here, '../data/tables.json'));
  const out = arg('--out', path.join(here, '../generated/architecture'));
  const paths = renderTraces(JSON.parse(fs.readFileSync(traces, 'utf8')), JSON.parse(fs.readFileSync(tablesFile, 'utf8')), out);
  console.log(`rendered ${paths.length} files into ${path.relative(process.cwd(), out)}`);
}
