import { quoteLiteral } from '../../tables/ddl/physical';

export interface SqlSegment {
  text: string;
  /** true for SQL text outside '...' / E'...' / "..." (placeholders and `;` only count here). */
  code: boolean;
}

/**
 * Splits SQL into code and quoted segments. Handles `''` and `""` escapes, and backslash escapes inside E'...'
 * (an `E`/`e` not itself part of an identifier). Fails closed on what it cannot model: in code, `--`, `/*`, any `$` not
 * starting a `$n` placeholder (dollar quoting), and a placeholder glued to an identifier character or quote. An
 * unterminated literal simply runs to the end (everything after it is not code).
 */
/** Throws on code the scanner cannot model safely (see scanSql). */
function checkCode(sql: string, i: number): void {
  const c = sql[i]!;
  const bad = (): never => {
    throw new Error(`unsupported SQL construct at offset ${i}`);
  };
  if ((c === '-' && sql[i + 1] === '-') || (c === '/' && sql[i + 1] === '*')) bad();
  if (c !== '$') return;
  if (!/\d/.test(sql[i + 1] ?? '')) bad();
  if (/[A-Za-z0-9_$]/.test(sql[i - 1] ?? '')) bad();
  let k = i + 1;
  while (/\d/.test(sql[k] ?? '')) k++;
  if (/[A-Za-z_$'"]/.test(sql[k] ?? '')) bad();
}

export function scanSql(sql: string): SqlSegment[] {
  const out: SqlSegment[] = [];
  let code = '';
  let i = 0;
  const flush = (): void => {
    if (code) out.push({ text: code, code: true });
    code = '';
  };
  while (i < sql.length) {
    const c = sql[i]!;
    if (c !== "'" && c !== '"') {
      checkCode(sql, i);
      code += c;
      i++;
      continue;
    }
    const escaped = c === "'" && /[Ee]/.test(sql[i - 1] ?? '') && !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? '');
    let j = i + 1;
    for (; j < sql.length; j++) {
      if (escaped && sql[j] === '\\') {
        j++;
        continue;
      }
      if (sql[j] === c) {
        if (sql[j + 1] === c) j++;
        else break;
      }
    }
    const start = escaped ? i - 1 : i; // the E prefix belongs to the literal
    if (escaped) code = code.slice(0, -1);
    flush();
    out.push({ text: sql.slice(start, j + 1), code: false });
    i = j + 1;
  }
  flush();
  return out;
}

const PLACEHOLDER = /\$(\d+)/g;
const CAST = /^(::[a-z][a-z0-9_ ]*(\[\])?)?$/;

function literal(v: unknown, cast: string): string {
  if (Array.isArray(v)) {
    if (!v.every((a) => typeof a === 'string')) throw new Error('inlineParams: unsupported array element (only string[] is allowed)');
    return `ARRAY[${v.map((a) => quoteLiteral(a)).join(', ')}]::text[]`;
  }
  if (v === null || v === undefined) return `NULL${cast}`;
  if (typeof v === 'string') return `${quoteLiteral(v)}${cast}`;
  if (typeof v === 'number' && Number.isFinite(v)) return `${quoteLiteral(String(v))}${cast}`;
  if (typeof v === 'bigint' || typeof v === 'boolean') return `${quoteLiteral(String(v))}${cast}`;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return `${quoteLiteral(v.toISOString())}${cast}`;
  throw new Error(`inlineParams: unsupported parameter value (${typeof v})`);
}

/**
 * Replaces each `$n` (outside literals) with a typed literal: `quoteLiteral(String(v))` plus `casts[n-1]`
 * (e.g. `'42.50'::numeric`). Accepted values: string, finite number, bigint, boolean, valid Date, null/undefined
 * (`NULL` plus the cast) and string[] (always `ARRAY[...]::text[]`, ignoring the cast); anything else throws.
 * `casts` must have one entry per parameter, each empty or a simple `::type` / `::type[]`. The placeholders must be
 * exactly `$1..$n`, each once, or it throws and nothing runs.
 */
export function inlineParams(compiled: { sql: string; parameters: readonly unknown[] }, casts: readonly string[]): string {
  const { sql, parameters } = compiled;
  if (casts.length !== parameters.length) throw new Error(`inlineParams: ${casts.length} casts for ${parameters.length} parameters`);
  for (const c of casts) if (!CAST.test(c)) throw new Error(`inlineParams: invalid cast ${JSON.stringify(c)}`);
  const segments = scanSql(sql);
  const seen = segments.filter((s) => s.code).flatMap((s) => [...s.text.matchAll(PLACEHOLDER)].map((m) => Number(m[1])));
  const exact = seen.length === parameters.length && new Set(seen).size === seen.length && seen.every((n) => n >= 1 && n <= parameters.length);
  if (!exact)
    throw new Error(`inlineParams: placeholders must be exactly $1..$${parameters.length}, each once (found ${seen.length}); parameters ${parameters.length}`);
  return segments
    .map((s) => (s.code ? s.text.replace(PLACEHOLDER, (_m, d: string) => literal(parameters[Number(d) - 1], casts[Number(d) - 1]!)) : s.text))
    .join('');
}

/** Throws when a `;` occurs outside literals. Strict: a single trailing `;` is refused too. */
export function assertSingleStatement(sql: string): void {
  if (scanSql(sql).some((s) => s.code && s.text.includes(';'))) throw new Error('expected a single statement');
}
