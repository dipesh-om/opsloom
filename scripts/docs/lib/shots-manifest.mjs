import { createHash } from 'node:crypto';
import path from 'node:path';

// The screenshot manifest (scripts/docs/shots.json), shared by shots.mjs and check.mjs's `images` rule.
export const SHOTS_DIR = 'docs/assets/shots/';
export const WORKSPACE = 'sample-ops';
const APPS = ['builder', 'ops', 'admin'];
// Where a capture path must sit: the builder serves a workspace at /w/<ws>, the ops app at /<ws>. The admin console is platform-wide (no workspace in its paths); it is only ever captured from a local stack that holds Sample Ops alone.
const WORKSPACE_ROOT = { builder: `/w/${WORKSPACE}`, ops: `/${WORKSPACE}`, admin: '/' };
const underWorkspace = (app, p) => {
  const root = WORKSPACE_ROOT[app];
  if (!root) return false;
  let u;
  try {
    u = new URL(p, 'http://x');
  } catch {
    return false;
  }
  // no dot segments, encoded separators or fragments: the path the browser opens must be the path that was checked
  if (u.pathname !== p.split(/[?#]/)[0] || /(^|\/)\.{1,2}(\/|$)|%2e|%2f|%5c|#/i.test(p)) return false;
  return root === '/' || u.pathname === root || u.pathname.startsWith(`${root}/`);
};
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// { shots, errors } from the manifest text. Entries of the older plain-path form (a string or { file | path | out }) are tolerated by fileOf() only.
export function parseManifest(text) {
  const errors = [];
  let data;
  try {
    data = JSON.parse(text ?? '[]');
  } catch {
    return { shots: [], errors: ['not valid JSON'] };
  }
  if (!Array.isArray(data)) return { shots: [], errors: ['the manifest must be a JSON array'] };
  const shots = [];
  const seen = new Set();
  data.forEach((e, i) => {
    const at = `entry ${i}`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) return errors.push(`${at}: not an object`);
    if (typeof e.id !== 'string' || !ID.test(e.id)) return errors.push(`${at}: id must be lower-case words joined by "-"`);
    if (seen.has(e.id)) errors.push(`${e.id}: duplicate id`);
    seen.add(e.id);
    if (!APPS.includes(e.app)) errors.push(`${e.id}: app must be one of ${APPS.join(', ')}`);
    if (typeof e.path !== 'string' || !e.path.startsWith('/') || e.path.startsWith('//') || /[\s\\]/.test(e.path)) errors.push(`${e.id}: path must be an absolute path on the app`);
    else if (!underWorkspace(e.app, e.path)) errors.push(`${e.id}: path must be under ${WORKSPACE_ROOT[e.app] ?? `/${WORKSPACE}`}`);
    if (!Array.isArray(e.viewport) || e.viewport.length !== 2 || !e.viewport.every((n) => Number.isInteger(n) && n >= 320 && n <= 3840)) errors.push(`${e.id}: viewport must be [width, height]`);
    if (e.theme !== 'light' && e.theme !== 'dark') errors.push(`${e.id}: theme must be light or dark`);
    if (e.open !== undefined && !(Array.isArray(e.open) && e.open.every((x) => typeof x === 'string' && x))) errors.push(`${e.id}: open must be a list of CSS selectors to click, in order`);
    if (typeof e.waitFor !== 'string' || !e.waitFor) errors.push(`${e.id}: waitFor must be a CSS selector`);
    if (!Array.isArray(e.usedBy) || e.usedBy.length === 0 || !e.usedBy.every((p) => typeof p === 'string' && p && !p.startsWith('/') && !p.includes('..'))) errors.push(`${e.id}: usedBy must list repo-relative pages`);
    shots.push(e);
  });
  return { shots, errors };
}

// The repo path of an entry's PNG: `<id>.png` for a shot, or the listed path for a plain-path entry.
export function fileOf(entry) {
  if (typeof entry === 'string') return entry.startsWith('docs/') ? entry : SHOTS_DIR + entry;
  if (entry && typeof entry.id === 'string') return `${SHOTS_DIR}${entry.id}.png`;
  const p = entry?.file ?? entry?.path ?? entry?.out ?? '';
  return p.startsWith('docs/') ? p : SHOTS_DIR + p;
}

// Relative path from a page to a shot, e.g. docs/concepts/a.md -> ../assets/shots/x.png; README.md -> docs/assets/shots/x.png.
export const refFrom = (page, id) => path.posix.relative(path.posix.dirname(page), `${SHOTS_DIR}${id}.png`);

const norm = (p) => path.posix.normalize(p);

// Findings (strings) for `shots.mjs --check`: files is the repo file list, read(p) the text of a file.
export function checkShots({ shots, files, read, bytes }) {
  const out = [];
  const ids = new Set(shots.map((s) => s.id));
  const pngs = files.filter((p) => p.startsWith(SHOTS_DIR) && p.endsWith('.png') && !p.slice(SHOTS_DIR.length).includes('/'));
  for (const s of shots) if (!pngs.includes(fileOf(s))) out.push(`${s.id}: no PNG at ${fileOf(s)}`);
  for (const p of pngs) if (!ids.has(p.slice(SHOTS_DIR.length, -4))) out.push(`${p}: PNG without an id in the manifest`);
  const mentions = (text, dir) => [...text.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|(?:src|href)="([^"]+)"/g)].map((m) => m[1] ?? m[2]).filter(Boolean).map((r) => norm(path.posix.join(dir || '.', r.split(/[?#]/)[0])));
  for (const s of shots) {
    for (const page of s.usedBy) {
      const text = files.includes(page) ? read(page) ?? '' : null;
      if (text === null) out.push(`${s.id}: usedBy page ${page} does not exist`);
      else if (!mentions(text, page.includes('/') ? page.slice(0, page.lastIndexOf('/')) : '').includes(fileOf(s))) out.push(`${s.id}: ${page} does not reference ${refFrom(page, s.id)}`);
    }
  }
  if (bytes) {
    const seen = new Map();
    for (const s of shots) {
      if (!pngs.includes(fileOf(s))) continue;
      const key = createHash('sha256').update(bytes(fileOf(s))).digest('hex');
      if (seen.has(key)) out.push(`${s.id}: identical image bytes to ${seen.get(key)} (a shot must show something its sibling does not)`);
      else seen.set(key, s.id);
    }
  }
  for (const p of files.filter((f) => /\.(md|html)$/.test(f) && f.startsWith('docs/') || f === 'README.md')) {
    const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    for (const ref of mentions(read(p) ?? '', dir)) {
      if (ref.startsWith(SHOTS_DIR) && !ids.has(ref.slice(SHOTS_DIR.length).replace(/\.png$/, ''))) out.push(`${p}: references ${ref}, which has no id in the manifest`);
    }
  }
  return out;
}
