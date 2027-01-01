// One exported function per rule: (ctx) => Finding[]. ctx = { root, files, read(p), exists(p), profile }.
import fs from 'node:fs';
import path from 'node:path';
import { headingSlugs, linkTargets } from './md.mjs';
import { fileOf } from './shots-manifest.mjs';
import { isBinaryPath, matchesAny, parseList } from './walk.mjs';
import { ABSENT_MESSAGE, loadTerms, termRe } from '../../lib/forbidden-terms.mjs';

const PLATFORM_DOCS = ['README.md', 'getting-started', 'concepts', 'scenarios', 'guides', 'architecture', 'operations', 'reference', 'testing', 'assets', 'internal'];
const WORKSPACE_DOCS = ['README.md', 'overview', 'flows', 'data-model', 'access', 'money', 'decisions', 'testing', 'archive'];

const f = (file, rule, detail) => ({ file, rule, detail });
const lineOf = (text, index) => text.slice(0, index).split('\n').length;
const isMd = (p) => p.endsWith('.md');
const inDocs = (p) => p.startsWith('docs/');
const readList = (ctx, p) => (ctx.exists(p) ? parseList(ctx.read(p) ?? '') : []);

// Files the content rules look at: everything under docs/ plus (platform) the root *.md.
function publicDocs(ctx) {
  return ctx.files.filter((p) => {
    if (ctx.profile === 'workspace') return inDocs(p) && !p.startsWith('docs/archive/');
    return inDocs(p) || (!p.includes('/') && isMd(p));
  });
}

export function layout(ctx) {
  const out = [];
  const allowed = new Set(ctx.profile === 'workspace' ? WORKSPACE_DOCS : PLATFORM_DOCS);
  const reported = new Set();
  for (const p of ctx.files) {
    if (p.startsWith('.claude/shots/')) out.push(f(p, 'layout', 'tracked file under .claude/shots (agent screenshots are not committed)'));
    if (!inDocs(p)) continue;
    const top = p.split('/')[1];
    if (!allowed.has(top) && !reported.has(top)) {
      reported.add(top);
      out.push(f(`docs/${top}`, 'layout', `not an allowed top-level entry of docs/ (allowed: ${[...allowed].join(', ')})`));
    }
    if (/\.(delivery|delivery-pending|browser-check)\.json$|\.finalize[^/]*\.json$/.test(p)) out.push(f(p, 'layout', 'tool output file must not be committed'));
  }
  return out;
}

function readable(ctx, p) {
  try {
    return ctx.read(p) != null;
  } catch {
    return false;
  }
}

const SCHEME = /^([a-z][a-z0-9+.-]*:|\/\/)/i;

function checkTarget(ctx, file, line, target, slugCache, out) {
  if (SCHEME.test(target) || target === '#top') return;
  const [rawPath, ...rest] = target.split('#');
  const anchor = rest.join('#');
  const clean = rawPath.split('?')[0];
  let dest;
  try {
    dest = decodeURIComponent(clean);
  } catch {
    dest = clean;
  }
  const resolved = dest === '' ? file : dest.startsWith('/') ? dest.slice(1) : path.posix.join(path.posix.dirname(file), dest);
  const norm = path.posix.normalize(resolved).replace(/\/$/, '');
  if (norm.startsWith('..') || !ctx.exists(norm)) {
    out.push(f(file, 'links', `line ${line}: broken link ${target}`));
    return;
  }
  if (norm === 'docs/internal' || norm.startsWith('docs/internal/')) {
    out.push(f(file, 'links', `line ${line}: links into docs/internal/ (${target}), which is removed on publish day`));
    return;
  }
  if (anchor && isMd(norm) && readable(ctx, norm)) {
    if (!slugCache.has(norm)) slugCache.set(norm, headingSlugs(ctx.read(norm) ?? ''));
    let a = anchor;
    try {
      a = decodeURIComponent(anchor);
    } catch {}
    if (!slugCache.get(norm).has(a.toLowerCase()) && !slugCache.get(norm).has(a)) out.push(f(file, 'links', `line ${line}: missing anchor ${target}`));
  }
}

export function links(ctx) {
  const out = [];
  const slugCache = new Map();
  const scope = ctx.profile === 'workspace' ? publicDocs(ctx) : ctx.files;
  for (const p of scope) {
    if (isMd(p)) {
      for (const { target, line } of linkTargets(ctx.read(p) ?? '')) checkTarget(ctx, p, line, target, slugCache, out);
    } else if (p.endsWith('.html')) {
      const base = p.replace(/\.html$/, '');
      const sibling = `${path.posix.dirname(p)}/src/${path.posix.basename(base)}.json`;
      if (ctx.exists(sibling)) continue; // archify output, generated
      const html = ctx.read(p) ?? '';
      for (const m of html.matchAll(/\b(?:href|src)\s*=\s*"([^"]*)"/g)) {
        if (m[1]) checkTarget(ctx, p, lineOf(html, m.index), m[1], slugCache, out);
      }
    }
  }
  return out;
}

export function codeRefs(ctx) {
  const out = [];
  const ignore = readList(ctx, 'scripts/docs/code-refs-ignore.txt');
  const INTERNAL = /(?<![\w@-])docs\/internal(?:\/[^\s'"`)>\]]*)?/g;
  const REF = /(?<![\w/.\-@])docs\/[A-Za-z0-9_.\-/]*/g;
  for (const p of ctx.files) {
    if (isBinaryPath(p) || matchesAny(ignore, p)) continue;
    const outside = !inDocs(p);
    if (!outside && p.startsWith('docs/archive/')) continue;
    const text = ctx.read(p);
    if (text == null) continue;
    for (const m of text.matchAll(INTERNAL)) {
      out.push(f(p, 'code-refs', `line ${lineOf(text, m.index)}: points into docs/internal/ (${m[0]}), which is removed on publish day`));
    }
    for (const m of text.matchAll(REF)) {
      const next = text[m.index + m[0].length] ?? '';
      if (/[$*<{[%]/.test(next)) continue; // template or glob: only the literal prefix is known
      const ref = m[0].replace(/[.,;:\-]+$/, '').replace(/\/+$/, '');
      if (ref === 'docs') continue;
      const where = `line ${lineOf(text, m.index)}`;
      if (ref === 'docs/internal' || ref.startsWith('docs/internal/')) continue;
      if (outside && !ctx.exists(ref)) {
        out.push(f(p, 'code-refs', `${where}: names missing docs path ${ref}`));
      }
    }
  }
  return out;
}

// The docs site: everything tracked under apps/docs, plus apps/docs/generated, which is git-ignored (so not in ctx.files).
function siteFiles(ctx) {
  const set = new Set(ctx.files.filter((p) => p.startsWith('apps/docs/')));
  const walk = (rel) => {
    const abs = path.join(ctx.root, rel);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${rel}/${e.name}`);
      else set.add(`${rel}/${e.name}`);
    }
  };
  walk('apps/docs/generated');
  return [...set].sort();
}

/** The customer name, read from scripts/forbidden-terms.txt (a public copy has no such file: the rule says so and passes). */
export function customerNames(ctx) {
  const out = [];
  const re = termRe(loadTerms(ctx.root));
  if (!re) {
    console.log(ABSENT_MESSAGE);
    return out;
  }
  const allow = readList(ctx, 'scripts/docs/term-allow.txt');
  const scope = ctx.profile === 'workspace' ? publicDocs(ctx) : [...new Set([...publicDocs(ctx), ...siteFiles(ctx)])];
  for (const p of scope) {
    if (matchesAny(allow, p)) continue;
    if (re.test(p)) out.push(f(p, 'customer-names', 'file or folder name contains a forbidden term'));
    if (isBinaryPath(p)) continue;
    const text = ctx.read(p);
    if (text == null) continue;
    const m = re.exec(text);
    if (m) out.push(f(p, 'customer-names', `line ${lineOf(text, m.index)}: "${m[0]}" outside docs/internal/`));
  }
  return out;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE = /(?<![\w.])(?:\+?91[\s-]?)?[6-9]\d{9}(?!\d)/g;
const HOME = /(?<!\w)\/(?:Users|home)\/[a-z][\w.-]+/g;

export function personal(ctx) {
  const out = [];
  for (const p of publicDocs(ctx)) {
    const text = ctx.read(p);
    if (text == null) continue;
    for (const m of text.matchAll(EMAIL)) {
      if (/@([a-z0-9-]+\.)*example\.(com|org|test)$/i.test(m[0]) || /^noreply@/i.test(m[0])) continue;
      out.push(f(p, 'personal', `line ${lineOf(text, m.index)}: email address ${m[0]}`));
      break;
    }
    const phone = PHONE.exec(text);
    PHONE.lastIndex = 0;
    if (phone) out.push(f(p, 'personal', `line ${lineOf(text, phone.index)}: phone number`));
    const home = HOME.exec(text);
    HOME.lastIndex = 0;
    if (home) out.push(f(p, 'personal', `line ${lineOf(text, home.index)}: home-directory path ${home[0]}`));
  }
  return out;
}

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|tiff?)$/i;
const SHOTS = 'docs/assets/shots/';

export function images(ctx) {
  const out = [];
  let listed = [];
  if (ctx.exists('scripts/docs/shots.json')) {
    try {
      const data = JSON.parse(ctx.read('scripts/docs/shots.json') ?? '[]');
      listed = (Array.isArray(data) ? data : []).map(fileOf);
    } catch {
      out.push(f('scripts/docs/shots.json', 'images', 'not valid JSON'));
    }
  }
  const known = new Set(listed);
  for (const p of ctx.files) {
    if (!inDocs(p) || !IMAGE.test(p)) continue;
    if (!p.startsWith(SHOTS)) out.push(f(p, 'images', `image outside ${SHOTS}`));
    else if (!known.has(p)) out.push(f(p, 'images', 'not listed in scripts/docs/shots.json'));
  }
  return out;
}

export function snippets(ctx) {
  const out = [];
  for (const p of publicDocs(ctx).filter(isMd)) {
    const lines = (ctx.read(p) ?? '').split('\n');
    lines.forEach((ln, i) => {
      const m = ln.match(/^\s*<!--\s*snippet:\s*(\S+?)(?:#L(\d+)-L(\d+))?\s*-->\s*$/);
      if (!m) return;
      const open = lines[i + 1]?.match(/^\s*(`{3,}|~{3,})/);
      if (!open) {
        out.push(f(p, 'snippets', `line ${i + 1}: snippet marker not followed by a fenced block`));
        return;
      }
      const body = [];
      let j = i + 2;
      while (j < lines.length && !lines[j].trim().startsWith(open[1])) body.push(lines[j++]);
      if (!ctx.exists(m[1])) {
        out.push(f(p, 'snippets', `line ${i + 1}: cited file ${m[1]} is missing`));
        return;
      }
      let src = (ctx.read(m[1]) ?? '').replace(/\n$/, '').split('\n');
      if (m[2]) src = src.slice(Number(m[2]) - 1, Number(m[3]));
      if (src.join('\n') !== body.join('\n')) out.push(f(p, 'snippets', `line ${i + 1}: block differs from ${m[1]}${m[2] ? `#L${m[2]}-L${m[3]}` : ''}`));
    });
  }
  return out;
}
