// Dead-object candidates for the init file (spec §3.2). Read-only: it reports, it never removes.
import { splitEntries } from './baseline.mjs';

export const SEARCH_PATHS = ['apps', 'packages', 'scripts', 'db/tests', 'db/seed.sql', 'db/seed.dev.sql'];
// the Kysely schema is generated from the database, so it names every object and proves nothing
export const IGNORED_FILES = ['apps/server/src/db/schema.generated.ts'];

const DEFINERS = new Set(['TABLE', 'VIEW', 'MATERIALIZED VIEW', 'FUNCTION', 'PROCEDURE', 'TYPE', 'DOMAIN', 'SEQUENCE']);
// entry types that hang off another object and are never a reader of it
const DEPENDENTS = new Set(['ACL', 'DEFAULT ACL', 'COMMENT', 'SEQUENCE OWNED BY']);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bareName = (name) => name.replace(/\(.*$/s, '');

export function searchFiles(tracked) {
  return tracked.filter((f) => !IGNORED_FILES.includes(f)
    && SEARCH_PATHS.some((p) => f === p || f.startsWith(`${p}/`)));
}

export function tokensOf(text) {
  return new Set(text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
}

// 1-based line of each entry's `-- Name:` header, found in order
function headerLines(initSql, entries) {
  const lines = initSql.split('\n');
  const out = [];
  let from = 0;
  for (const en of entries) {
    const want = `-- Name: ${en.name}; Type: ${en.type}; Schema: ${en.schema};`;
    let i = from;
    while (i < lines.length && !lines[i].startsWith(want)) i += 1;
    out.push(i < lines.length ? i + 1 : 0);
    from = i < lines.length ? i + 1 : from;
  }
  return out;
}

export function definedObjects(initSql) {
  const { entries } = splitEntries(initSql);
  const lines = headerLines(initSql, entries);
  return entries.flatMap((en, i) => (DEFINERS.has(en.type)
    ? [{ kind: en.type, schema: en.schema, name: bareName(en.name), line: lines[i] }] : []));
}

function internalRefs(obj, entries, selfIndex) {
  const re = new RegExp(`(?<![\\w.])${esc(obj.schema)}\\.(?:"${esc(obj.name)}"|${esc(obj.name)})(?![\\w])`);
  return entries.filter((en, i) => {
    if (i === selfIndex) return false;
    if (DEPENDENTS.has(en.type)) return false;
    // the object's own index, constraint, policy and trigger entries are named `<name> <thing>`
    if (en.name.startsWith(`${obj.name} `)) return false;
    return re.test(en.sql);
  }).length;
}

export function candidates({ initSql, repoTokens }) {
  const { entries } = splitEntries(initSql);
  const lines = headerLines(initSql, entries);
  const out = [];
  entries.forEach((en, i) => {
    if (!DEFINERS.has(en.type)) return;
    const obj = { kind: en.type, schema: en.schema, name: bareName(en.name), line: lines[i] };
    if (repoTokens.has(obj.name)) return;
    if (internalRefs(obj, entries, i) > 0) return;
    out.push(obj);
  });
  return out;
}

export function supabaseLeftovers(initSql) {
  const out = [];
  initSql.split('\n').forEach((text, i) => {
    if (text.trimStart().startsWith('--')) return;
    if (!/\b(GRANT|CREATE POLICY|ALTER DEFAULT PRIVILEGES)\b/.test(text)) return;
    if (/\bTO\b[^;]*\b(anon|authenticated|service_role)\b/.test(text)) out.push({ line: i + 1, text: text.trim() });
  });
  return out;
}

export function defaultInitFile({ explicit, exists }) {
  if (explicit) return explicit;
  for (const f of ['db/migrations/0001_init.sql', 'db/migrations/0001_baseline.sql']) if (exists(f)) return f;
  throw new Error('no init file: pass --init <file>');
}
