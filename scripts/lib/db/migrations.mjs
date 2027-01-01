// Pure migration rules shared by scripts/db.mjs.
import crypto from 'node:crypto';
import path from 'node:path';
import { parseDbTarget } from './create.mjs';
import { parseTarget } from './wipe.mjs';

// The four files applied before they were folded into 0001_init.sql, as recorded `<version>_<name>`.
export const OLD_APPLIED = ['0001_baseline', '0002_tracing', '0003_tracing_expiry', '0031_db_roles'];

// A database that recorded one of the old files whose file is gone from disk was built before the consolidation.
// Keyed on the full `<version>_<name>`, so a later 0002_<other slug> never matches. Returns a message or null.
export function preConsolidationProblem(applied, { files, local }) {
  const onDisk = new Set(files);
  const old = applied.map((r) => `${r.version}_${r.name}`).filter((id) => OLD_APPLIED.includes(id) && !onDisk.has(`${id}.sql`));
  if (!old.length) return null;
  const cure = local
    ? 'Run: node scripts/db.mjs reset'
    : 'Do not migrate it: re-baseline it from the release snapshot (node scripts/db.mjs baseline), or restore a snapshot built from this release';
  return `this database is pre-consolidation: it recorded ${old.join(', ')}, which were folded into 0001_init. ${cure}`;
}

export const INIT_FILE = '0001_init.sql';
export const MIGRATION_FILE = /^(\d{4})_([a-z0-9][a-z0-9_]*)\.sql$/;

export const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// db/migrations/FROZEN: two lines. While the file is absent nothing is frozen and 0001_init.sql stays editable.
const FROZEN_TEXT = /^sha256=([0-9a-f]{64})\ndate=(\d{4}-\d{2}-\d{2})\n?$/;
export function parseFrozen(text) {
  const m = FROZEN_TEXT.exec(text);
  if (!m) throw new Error('FROZEN must be two lines: sha256=<64 hex of 0001_init.sql> and date=<YYYY-MM-DD>');
  return { sha256: m[1], date: m[2] };
}
export const formatFrozen = ({ sha256: hash, date }) => `sha256=${hash}\ndate=${date}\n`;

// The init file must still hash to what FROZEN recorded.
export function frozenProblems({ frozenText, initSql }) {
  let frozen;
  try {
    frozen = parseFrozen(frozenText);
  } catch (e) {
    return [e.message];
  }
  const now = sha256(initSql);
  return now === frozen.sha256 ? [] : [`${INIT_FILE} changed after the freeze (FROZEN has sha256 ${frozen.sha256}, the file has ${now}); add a new migration file instead`];
}

// Versions used by more than one file: `migrate` keys applied rows by version, so the second file would be skipped silently.
export function duplicateVersions(names) {
  const seen = new Map();
  for (const n of names) seen.set(n.split('_')[0], (seen.get(n.split('_')[0]) ?? 0) + 1);
  return [...seen].filter(([, c]) => c > 1).map(([v]) => v).sort();
}

// `base` and `head` map file name to content (base: the merged state, head: this change). Merged migrations are append-only; before the freeze 0001_init.sql may change.
export function historyProblems({ base, head, frozen }) {
  const out = [];
  for (const [name, text] of base) {
    if (!head.has(name)) out.push(`${name}: deleted after it was merged`);
    else if (head.get(name) !== text && !(name === INIT_FILE && !frozen)) out.push(`${name}: edited after it was merged`);
  }
  const highest = [...base.keys()].map((n) => MIGRATION_FILE.exec(n)?.[1]).filter(Boolean).sort().pop() ?? '0000';
  for (const name of head.keys()) {
    if (base.has(name)) continue;
    const m = MIGRATION_FILE.exec(name);
    if (!m) out.push(`${name}: not NNNN_<slug>.sql`);
    else if (m[1] <= highest) out.push(`${name}: number ${m[1]} is not above the highest merged ${highest}; renumber it`);
  }
  for (const name of head.keys()) if (base.has(name) && !MIGRATION_FILE.test(name)) out.push(`${name}: not NNNN_<slug>.sql`);
  return out;
}

// The file the baseline generator writes: the init file before the freeze, db/schema.sql (a read-only reference) after.
export const referenceFile = (dbDir, { frozen }) => (frozen ? path.join(dbDir, 'schema.sql') : path.join(dbDir, 'migrations', INIT_FILE));

export const DEFAULT_STATEMENT_TIMEOUT = '60s';
const DURATION = /^\d+(?:ms|s|min|h)$/;
const DATA_KINDS = ['none', 'small', 'backfill'];

// The header is the leading comment lines of a migration file:
//   -- change: <text> / -- locks: none | <schema.table>[, …] ~<duration> / -- data: none|small|backfill / -- statement_timeout: <duration>
// Values are returned as written; headerProblems judges them.
export function parseHeader(sql) {
  const h = { change: null, locks: null, data: null, statementTimeout: DEFAULT_STATEMENT_TIMEOUT };
  for (const line of sql.split('\n')) {
    const t = line.trim();
    if (t === '') continue;
    if (!t.startsWith('--')) break;
    const m = /^--\s*(change|locks|data|statement_timeout)\s*:\s*(.*)$/i.exec(t);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'change') h.change = value || null;
    else if (key === 'data') h.data = value.toLowerCase() || null;
    else if (key === 'statement_timeout') h.statementTimeout = value;
    else if (value.toLowerCase() === 'none') h.locks = { tables: [], duration: null };
    else {
      const [names, ...rest] = value.split('~');
      const d = rest.join('~').trim();
      h.locks = { tables: names.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean), duration: DURATION.test(d) ? d : null };
    }
  }
  return h;
}

export function headerProblems(file, header) {
  const out = [];
  if (!header.change) out.push(`${file}: needs -- change:`);
  if (!header.locks) out.push(`${file}: needs -- locks:`);
  else if (header.locks.tables.length && !header.locks.duration) out.push(`${file}: locks: ${header.locks.tables.join(', ')} needs an expected hold time, e.g. ~5s (-- locks: <schema.table> ~<duration>)`);
  if (!DATA_KINDS.includes(header.data)) out.push(`${file}: needs -- data: none|small|backfill`);
  if (!DURATION.test(header.statementTimeout)) out.push(`${file}: statement_timeout must be <n>(ms|s|min|h), got "${header.statementTimeout}"`);
  return out;
}

// One pass over '…', "…", --…, /*…*/ and $tag$…$tag$. Comments are dropped; the statements come back trimmed, without their `;`.
export function splitStatements(sql) {
  const out = [];
  let cur = '';
  let i = 0;
  const flush = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  };
  while (i < sql.length) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const e = sql.indexOf('\n', i);
      i = e === -1 ? sql.length : e;
      cur += ' ';
    } else if (two === '/*') {
      const e = sql.indexOf('*/', i + 2);
      i = e === -1 ? sql.length : e + 2;
      cur += ' ';
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === c && sql[j + 1] !== c)) j += sql[j] === c ? 2 : 1;
      cur += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === '$' && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
      if (!tag) {
        cur += c;
        i++;
        continue;
      }
      const e = sql.indexOf(tag, i + tag.length);
      const end = e === -1 ? sql.length : e + tag.length;
      cur += sql.slice(i, end);
      i = end;
    } else if (c === ';') {
      flush();
      i++;
    } else {
      cur += c;
      i++;
    }
  }
  flush();
  return out;
}

const T = '((?:"?[a-z0-9_]+"?\\.)?"?[a-z0-9_]+"?)';
const VOLATILE = /\badd (?:column )?(?:if not exists )?.*\bdefault\b.*\b(?:gen_random_uuid|random|clock_timestamp|timeofday|nextval|uuid_v7|uuid_generate_v4)\s*\(/;
const qualify = (t) => {
  const n = t.replace(/"/g, '').toLowerCase();
  return n.includes('.') ? n : `public.${n}`;
};

// Statements that hold a long lock on a table (a rewrite or a full scan under ACCESS EXCLUSIVE/SHARE) unless the header names the table in -- locks:.
// Tables created in the same file are exempt (nobody else can see them yet). Patterns are anchored at the statement start, so function bodies and comments never match.
export function lockGuardProblems(file, sql, header) {
  const statements = splitStatements(sql).map((s) => s.toLowerCase().replace(/\s+/g, ' ').trim());
  const created = new Set();
  for (const s of statements) {
    const m = new RegExp(`^create (?:(?:global |local )?(?:temp|temporary) |unlogged )?table (?:if not exists )?${T}`).exec(s);
    if (m) created.add(qualify(m[1]));
  }
  const named = new Set((header?.locks?.tables ?? []).map(qualify));
  const out = [];
  const hit = (kind, table) => {
    const t = qualify(table);
    if (!created.has(t) && !named.has(t)) out.push(`${file}: ${kind} on ${t} holds a long lock; name the table in -- locks: <table> ~<duration>`);
  };
  for (const s of statements) {
    let m = new RegExp(`^alter table (?:only )?(?:if exists )?(?:only )?${T} (.*)$`).exec(s);
    if (m) {
      const [, table, rest] = m;
      if (/\balter column [^ ]+ (?:set data )?type\b/.test(rest)) hit('type change', table);
      if (VOLATILE.test(rest)) hit('volatile default', table);
      if (/\bgenerated always as\b.*\bstored\b/.test(rest)) hit('stored generated column', table);
      if (/\bset not null\b/.test(rest)) hit('set not null', table);
      if (/\badd (?:constraint [^ ]+ )?(?:check|foreign key)\b/.test(rest) && !/\bnot valid\b/.test(rest)) hit('validated constraint', table);
      if (/\bset (?:logged|unlogged)\b/.test(rest)) hit('table rewrite (set logged/unlogged)', table);
      continue;
    }
    m = new RegExp(`^create (?:unique )?index (?:concurrently )?(?:if not exists )?(?:[^ ]+ )?on (?:only )?${T}`).exec(s);
    if (m) {
      hit('index build', m[1]);
      continue;
    }
    m = new RegExp(`^vacuum (?:\\([^)]*\\) )?full (?:[a-z_ ]*)?${T}`).exec(s) ?? new RegExp(`^cluster (?:verbose )?${T}`).exec(s);
    if (m) hit('table rewrite (vacuum full/cluster)', m[1]);
  }
  return out;
}

export const LOCK_TIMEOUT = '5s';

// `migrate --live <db>@<host>:<port> [--dry-run]`; `args` are the arguments after `migrate`.
export function parseLiveArgs(args) {
  let target = null;
  let dryRun = false;
  let live = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--live') {
      live = true;
      target = parseDbTarget(args[++i]);
    } else if (args[i] === '--dry-run') dryRun = true;
    else throw new Error(`unknown argument ${args[i]}`);
  }
  if (!live) throw new Error('--dry-run needs --live <db>@<host>:<port>');
  return { target, dryRun };
}

// The target must be DB_URL's own database (the wb_owner login), and never the pooler or the gateway.
export function checkLiveTarget(target, dbUrl) {
  if (['6543', '8000'].includes(target.port)) throw new Error(`refusing port ${target.port} (pooler/gateway, not a direct session connection)`);
  const d = parseTarget(dbUrl);
  if (d.db !== target.db || d.host !== target.host || d.port !== target.port) {
    throw new Error(`${target.db}@${target.host}:${target.port} does not match DB_URL (${d.db}@${d.host}:${d.port}); refusing`);
  }
}

// Run at the start of each file's transaction.
export const liveSetup = (header) => [`set local lock_timeout = '${LOCK_TIMEOUT}'`, `set local statement_timeout = '${header.statementTimeout}'`];

export function pendingListing(pending) {
  if (!pending.length) return 'pending (0)';
  const lines = pending.map(({ version, name, header }) => {
    const l = header.locks;
    const locks = !l ? '(missing)' : l.tables.length ? `${l.tables.join(', ')} ~${l.duration ?? '?'}` : 'none';
    return `  ${version}_${name}  change: ${header.change ?? '(missing)'} | locks: ${locks} | data: ${header.data ?? '(missing)'} | timeout: ${header.statementTimeout}`;
  });
  return `pending (${pending.length}):\n${lines.join('\n')}`;
}

// Rows per table before and after an upgrade: a table that lost rows or vanished is a problem, growth is not.
export function rowCountProblems(before, after) {
  const out = [];
  for (const [t, n] of before) {
    if (!after.has(t)) out.push(`${t}: gone after the upgrade (${n} rows before)`);
    else if (after.get(t) < n) out.push(`${t}: ${n} rows before the upgrade, ${after.get(t)} after`);
  }
  return out;
}

// Before the freeze the checks only report ("dry"): exit 0. Once FROZEN exists they block.
export function report(problems, { frozen }) {
  if (!problems.length) return { lines: ['ok'], exitCode: 0 };
  return frozen ? { lines: problems, exitCode: 1 } : { lines: problems.map((p) => `dry (would fail): ${p}`), exitCode: 0 };
}
