import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// Task 7i: a data table is named ONLY through `tableRef` / `tableRefSql` (ddl/physical.ts), and the `guard` they return
// is used. Source lint (no DB). Specs and physical.ts are not scanned. `test/lint/table-ref-allowlist.txt` is FROZEN: one
// repo-relative path per line, the files that violate today. The list can only shrink: a file that no longer violates must
// be deleted from it (this test fails otherwise), and a new violating file cannot be added by a peer (it fails too).

const ROOT = join(__dirname, '..', '..', '..', '..', '..', '..'); // repo root
const SRC = join(ROOT, 'apps', 'server', 'src');
const ALLOWLIST = join(ROOT, 'apps', 'server', 'test', 'lint', 'table-ref-allowlist.txt');
const PHYSICAL = 'apps/server/src/modules/tables/ddl/physical.ts';
const SCHEMA_NAME_OK = new Set(['apps/server/src/modules/tables/workspace-schemas.ts', 'apps/server/src/modules/tables/ddl/ddl-builder.ts']);
/** Marks a tableRef/guards call whose statement is covered by RowWriter's shared-lock check (comment on the call line or the line above). */
const COVERED = 'table-ref-lint: guard-covered';

/** Comments blanked out (same length, newlines kept) so line numbers survive and commented code never matches. */
function stripComments(src: string): string {
  const blank = (m: string): string => m.replace(/[^\n]/g, ' ');
  return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p: string) => p + blank(m.slice(p.length)));
}

const lineOf = (src: string, idx: number): number => src.slice(0, idx).split('\n').length;

/** Index of the `}` closing the innermost block that contains `from` (naive brace count; template `${}` is balanced). */
function enclosingBlockEnd(src: string, from: number): number {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return src.length;
}

const TABLE_RECEIVER = /^(meta|table|fresh|target|linked|tbl|\w*Meta|\w*Table)$/i;

/** Raw construction of a data-table reference (rule b). */
const RAW_RULES: { name: string; re: RegExp; test?: (m: RegExpExecArray) => boolean }[] = [
  { name: 'sql.id(<x>.schema, ...)', re: /\bsql\.id\(\s*[\w.$?!]*\bschema\b\s*,/g },
  { name: 'sql.table(`...schema/physicalName...`)', re: /\bsql\.table\(\s*`[^`]*(?:schema|physicalName)/g },
  { name: 'q(<x>.schema) / quoteIdent(<x>.schema)', re: /\b(?:q|quoteIdent)\(\s*[\w.$?!]*\.schema\s*\)/g },
  {
    name: 'quoteIdent(<table meta>.physicalName)',
    re: /\bquoteIdent\(\s*([\w$?!]+(?:\.[\w$?!]+)*)\.physicalName\s*\)/g,
    test: (m) => TABLE_RECEIVER.test(m[1]!.split('.').pop()!.replace(/[?!]/g, '')),
  },
  { name: '`${..schema}.${..physicalName}` template', re: /\$\{[^}]*\bschema\b[^}]*\}\s*\.\s*\$\{[^}]*physicalName[^}]*\}/g },
  { name: '`data_${` schema name', re: /`data_\$\{/g },
];

/** Imports from `physical` of generators that name a data table (rule b, import form). */
function importRules(file: string, src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"][^'"]*\/physical['"]/g)) {
    const names = m[1]!.split(',').map((s) => s.trim().split(/\s+as\s+/)[0]!.trim()).filter(Boolean);
    for (const n of names) {
      const bad = ['tableName', 'columnName', 'qualifiedTable', 'qualifiedSequence'].includes(n) || (n === 'schemaName' && !SCHEMA_NAME_OK.has(file));
      if (bad) out.push(`L${lineOf(src, m.index!)}: imports ${n} from physical (name a data table through tableRef)`);
    }
  }
  return out;
}

/** Rule (a): the `guard` of every tableRef / tableRefSql / guards / guardsSql result is used in its scope. */
function guardRules(src: string, raw: string): string[] {
  const out: string[] = [];
  const rawLines = raw.split('\n');
  for (const m of src.matchAll(/\b(tableRefSql|tableRef|guardsSql|guards)\(/g)) {
    const at = m.index!;
    const ln = lineOf(src, at);
    if ((rawLines[ln - 1] ?? '').includes(COVERED) || (rawLines[ln - 2] ?? '').includes(COVERED)) continue;
    const fn = m[1]!;
    const head = src.slice(Math.max(0, at - 300), at);
    const scope = src.slice(at + m[0].length, enclosingBlockEnd(src, at));
    const decl = /\b(?:const|let)\s+(\{[^}]*\}|\w+)\s*(?::[^=]+)?=\s*(?:await\s+)?$/.exec(head);
    if (!decl) {
      // inline: `tableRef(m).rel` drops the guard; `.guard`, or a guards()/guardsSql() used in place, is fine
      if (fn.startsWith('tableRef')) {
        const close = closingParen(src, at + m[0].length - 1);
        if (!/^\s*\.\s*guard\b/.test(src.slice(close + 1))) out.push(`L${ln}: ${fn}(...) used inline without .guard`);
      }
      continue;
    }
    const target = decl[1]!;
    if (target.startsWith('{')) {
      if (fn.startsWith('guards')) continue; // not a destructurable result
      const props = target.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
      const g = props.find((p) => p === 'guard' || p.startsWith('guard:') || p.startsWith('guard ='));
      if (!g) {
        out.push(`L${ln}: ${fn}(...) destructured without \`guard\``);
        continue;
      }
      const alias = g.includes(':') ? g.split(':')[1]!.trim() : 'guard';
      if (!new RegExp(`(?<![\\w.$])${alias.replace('$', '\\$')}(?![\\w$])`).test(scope)) out.push(`L${ln}: guard from ${fn}(...) is never used in its scope`);
    } else {
      const ok = fn.startsWith('guards')
        ? new RegExp(`(?<![\\w.$])${target}(?![\\w$])`).test(scope)
        : new RegExp(`\\b${target}\\.guard\\b|\\{[^}]*\\bguard\\b[^}]*\\}\\s*=\\s*${target}\\b`).test(scope);
      if (!ok) out.push(`L${ln}: guard from ${fn}(...) (${target}) is never used in its scope`);
    }
  }
  return out;
}

function closingParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return i;
  }
  return src.length;
}

/** All violations of one file (`file` is repo-relative with `/`), as `Lnn: message`. */
export function lintSource(file: string, raw: string): string[] {
  const src = stripComments(raw);
  const out: string[] = [];
  for (const r of RAW_RULES) {
    for (const m of src.matchAll(r.re)) if (!r.test || r.test(m)) out.push(`L${lineOf(src, m.index!)}: raw data-table reference, ${r.name}`);
  }
  out.push(...importRules(file, src), ...guardRules(src, raw));
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return n.endsWith('.ts') && !n.endsWith('.spec.ts') && !n.endsWith('.d.ts') ? [p] : [];
  });
}

const rel = (p: string): string => relative(ROOT, p).split(sep).join('/');

function allowlist(): string[] {
  return readFileSync(ALLOWLIST, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

describe('[tables] tableRef lint: data tables are named only through tableRef, with their guard', () => {
  const found = new Map<string, string[]>();
  for (const p of sourceFiles(SRC)) {
    const f = rel(p);
    if (f === PHYSICAL) continue;
    const v = lintSource(f, readFileSync(p, 'utf8'));
    if (v.length) found.set(f, v);
  }
  const listed = allowlist();

  test('no file outside the frozen allowlist violates', () => {
    const fresh = [...found].filter(([f]) => !listed.includes(f));
    expect(fresh.map(([f, v]) => `${f}\n    ${v.slice(0, 5).join('\n    ')}`)).toEqual([]);
  });

  test('every allowlisted file still violates (delete converted files from the allowlist)', () => {
    expect(listed.filter((f) => !found.has(f))).toEqual([]);
  });

  test('the allowlist names real files, once each', () => {
    expect(listed.filter((f) => !existsSync(join(ROOT, f)))).toEqual([]);
    expect(listed.filter((f, i) => listed.indexOf(f) !== i)).toEqual([]);
  });

  describe('self-test', () => {
    const F = 'apps/server/src/modules/x/y.ts';
    const bad: [string, string][] = [
      ['sql.id(schema, physicalName)', 'const rel = sql.id(meta.schema, meta.physicalName);'],
      ['sql.id(schema, ..) optional chain', 'sql`select 1 from ${sql.id(target.meta.schema, target.meta.physicalName)} r`'],
      ['sql.table template', 'sql.table(`${meta.schema}.${meta.physicalName}`)'],
      ['q(schema)', 'const p = `select 1 from ${q(linked.schema)}.${q(linked.physicalName)}`;'],
      ['quoteIdent(meta.physicalName)', 'const t = quoteIdent(meta.physicalName);'],
      ['template schema.physicalName', 'const physical = `${meta.schema}.${meta.physicalName}`;'],
      ['data_ template', 'const s = `data_${hex(ws)}`;'],
      ['qualifiedTable import', "import { qualifiedTable, quoteIdent } from '../ddl/physical';"],
      ['multi-line tableName import', "import {\n  columnName,\n  tableRef,\n} from './ddl/physical';"],
      ['schemaName import', "import { schemaName } from '../tables/ddl/physical';"],
      ['guard not destructured', 'async function f(m) {\n  const { rel } = tableRef(m);\n  return sql`select 1 from ${rel}`;\n}'],
      ['guard destructured but unused', 'async function f(m) {\n  const { rel, guard } = tableRef(m);\n  return sql`select 1 from ${rel}`;\n}'],
      ['guard unused in own scope (used elsewhere)', 'function a(m) {\n  const { rel, guard } = tableRef(m);\n  return rel;\n}\nfunction b() { return guard; }'],
      ['result object without .guard', 'function f(m) {\n  const r = tableRef(m);\n  return sql`select 1 from ${r.rel}`;\n}'],
      ['inline .rel', 'const q = sql`select 1 from ${tableRef(m).rel}`;'],
      ['guards() result unused', 'function f(a, b) {\n  const g = guards(a, b);\n  return 1;\n}'],
      ['tableRefSql without guard', 'function f(m, p) {\n  const { rel } = tableRefSql(m, p);\n  return rel;\n}'],
    ];
    test.each(bad)('catches: %s', (_n, snippet) => {
      expect(lintSource(F, snippet).length).toBeGreaterThan(0);
    });

    const good: [string, string][] = [
      ['guard used', 'function f(m) {\n  const { rel, guard } = tableRef(m);\n  return sql`select 1 from ${rel} where ${guard}`;\n}'],
      ['guard aliased and used', 'function f(m) {\n  const { rel, guard: g } = tableRef(m);\n  return sql`from ${rel} where ${g}`;\n}'],
      ['object used via .guard', 'function f(m) {\n  const r = tableRef(m);\n  return sql`from ${r.rel} where ${r.guard}`;\n}'],
      ['guards() inline', 'const s = sql`select 1 from ${rel} where ${guards(a, b)}`;'],
      ['guards() const used', 'function f(a) {\n  const g = guards(a);\n  return sql`where ${g}`;\n}'],
      ['column ident', 'const c = sql.id(col.physicalName); const q = quoteIdent(column.physicalName);'],
      ['schemaName from workspace-schemas is fine for ddl-builder', "import { schemaName } from './physical';"],
      ['commented raw ref', '// sql.id(meta.schema, meta.physicalName)\n/* data_${x} */'],
      ['covered by shared lock', 'function f(m) {\n  // table-ref-lint: guard-covered (RowWriter shared lock)\n  const { rel } = tableRef(m);\n  return rel;\n}'],
      ['tableRefSql guard used', 'function f(m, p) {\n  const { rel, guard } = tableRefSql(m, p);\n  return `select 1 from ${rel} where ${guard}`;\n}'],
      ['savepoint ident', 'sql`savepoint ${sql.id(SAVEPOINT)}`'],
      ['"let" inside a word before the call', 'function f(m) {\n  if (!m) return { archived: 0, deleted: 0 };\n  const { rel, guard } = tableRef(m);\n  return sql`from ${rel} where ${guard}`;\n}'],
    ];
    test.each(good)('accepts: %s', (n, snippet) => {
      const file = n.startsWith('schemaName') ? 'apps/server/src/modules/tables/ddl/ddl-builder.ts' : F;
      expect(lintSource(file, snippet)).toEqual([]);
    });
  });
});
