import { isUuid, REPORT_KEY_RE, REPORT_LIMITS } from '@wb/types';
import { PlatformError } from '../../common/errors';

// (Task 23, spec §7.1-7.3) The DDL of a report's objects. Pure: every name is checked before it is quoted (`schema` is the
// workspace data schema from `WorkspaceSchemas.of`, `key` a report key, column names come from the compiler), the workspace
// goes into the wrapper view as a validated uuid literal, and the SELECT must be one statement.

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
/** At most this many extra indexes per report (`__i1`…`__i3`). */
const MAX_EXTRA_INDEXES = REPORT_LIMITS.maxExtraIndexes;

const ident = (name: string): string => {
  if (!IDENT_RE.test(name)) throw new PlatformError('internal', `report sql: invalid identifier ${JSON.stringify(name)}`);
  return `"${name}"`;
};

export interface ReportObjects {
  /** The quoted schema. */
  schema: string;
  /** Quoted, schema-qualified names. */
  mv: string;
  view: string;
  next: string;
  /** Unquoted index names (they live in the schema's namespace). */
  names: { mv: string; view: string; next: string; u: string; nu: string; i: string[]; ni: string[] };
}

/** `r_<key>`, `r_<key>__v`, `__u`, `__i1…3` and the build-time `__n`, `__nu`, `__ni1…3` (§7.1). */
export function reportObjects(schema: string, key: string): ReportObjects {
  if (!REPORT_KEY_RE.test(key)) throw new PlatformError('internal', `report sql: invalid report key ${JSON.stringify(key)}`);
  const base = `r_${key}`;
  const names = {
    mv: base,
    view: `${base}__v`,
    next: `${base}__n`,
    u: `${base}__u`,
    nu: `${base}__nu`,
    i: [1, 2, 3].map((k) => `${base}__i${k}`),
    ni: [1, 2, 3].map((k) => `${base}__ni${k}`),
  };
  const s = ident(schema);
  return { schema: s, mv: `${s}.${ident(names.mv)}`, view: `${s}.${ident(names.view)}`, next: `${s}.${ident(names.next)}`, names };
}

/**
 * The SELECT must be exactly one statement: no `;` outside a quoted literal or identifier. The compiler guarantees it (§12.4);
 * this is the second check, because the text is placed after `create materialized view … as` and sent as a simple query.
 */
export function assertSingleStatement(select: string): string {
  const bad = (why: string): never => {
    throw new PlatformError('internal', `report sql: ${why}`);
  };
  let quote: string | null = null;
  for (let i = 0; i < select.length; i++) {
    const ch = select[i];
    if (quote !== null) {
      if (ch === quote) quote = null; // a doubled quote closes and reopens, which is the same state
      continue;
    }
    if (ch === "'" || ch === '"') {
      // E'..' (backslash escapes) and U&'..' / U&"..": the compiler never emits them, and they change what a quote means
      const prev2 = select.slice(Math.max(0, i - 2), i);
      if (ch === "'" && /(^|[^A-Za-z0-9_])[eE]$/.test(prev2)) bad('an escape-string literal is not allowed in the SELECT');
      if (/[uU]&$/.test(prev2)) bad('a unicode-escape literal is not allowed in the SELECT');
      quote = ch;
    } else if (ch === ';') bad('the SELECT must be one statement');
    else if (ch === '$') bad('dollar quoting is not allowed in the SELECT');
    else if (ch === '\\') bad('a backslash outside a literal is not allowed in the SELECT');
    else if ((ch === '-' && select[i + 1] === '-') || (ch === '/' && select[i + 1] === '*')) bad('comments are not allowed in the SELECT');
  }
  if (quote !== null) bad('unterminated literal in the SELECT');
  if (!/^\s*(select|with)\b/i.test(select)) bad('the SQL is not a SELECT');
  return select;
}

/** The dimension columns that get a unique index; the extra indexes lead with the later dimensions (the first is already the unique index's lead). */
export function extraIndexColumns(dimensionColumns: readonly string[]): string[] {
  return dimensionColumns.slice(1, 1 + MAX_EXTRA_INDEXES).map((c) => {
    ident(c);
    return c;
  });
}

/** Step 2 (§7.2): the build-time view `WITH NO DATA`, its unique index (`nulls not distinct`) and the extra indexes. Starts by dropping a leftover of an earlier attempt. */
export function createBuildSql(o: ReportObjects, select: string, dimensionColumns: readonly string[]): string[] {
  const out = [`drop materialized view if exists ${o.next}`, `create materialized view ${o.next} as ${assertSingleStatement(select)} with no data`];
  if (dimensionColumns.length > 0) {
    out.push(`create unique index ${ident(o.names.nu)} on ${o.next} (${dimensionColumns.map(ident).join(', ')}) nulls not distinct`);
  }
  extraIndexColumns(dimensionColumns).forEach((c, k) => out.push(`create index ${ident(o.names.ni[k])} on ${o.next} (${ident(c)})`));
  return out;
}

/** Step 4 (§7.2/§7.3): drop the old objects, rename the build-time ones, wrapper view and grants. `ws` is a uuid, interpolated only after the check. */
export function swapSql(o: ReportObjects, ws: string, dimensionColumns: readonly string[]): string[] {
  if (!isUuid(ws)) throw new PlatformError('internal', 'report sql: workspace id is not a uuid');
  const out = [
    `drop view if exists ${o.view}`,
    `drop materialized view if exists ${o.mv}`,
    `alter materialized view ${o.next} rename to ${ident(o.names.mv)}`,
  ];
  if (dimensionColumns.length > 0) out.push(`alter index ${o.schema}.${ident(o.names.nu)} rename to ${ident(o.names.u)}`);
  extraIndexColumns(dimensionColumns).forEach((_c, k) => out.push(`alter index ${o.schema}.${ident(o.names.ni[k])} rename to ${ident(o.names.i[k])}`));
  out.push(
    `create view ${o.view} as select * from ${o.mv} where (select private.is_member('${ws.toLowerCase()}'::uuid))`,
    `revoke all on ${o.mv} from public, wb_app`,
    `revoke all on ${o.view} from public, wb_app`,
    `grant select on ${o.view} to wb_app`,
    // the workspace role (X2) mirrors wb_app: default privileges gave it the matview and the view, only the view may stay
    `do $do$ begin if exists (select 1 from pg_catalog.pg_roles where rolname = 'wb_ws_${ws.toLowerCase().replaceAll('-', '')}') then `
      + `execute 'revoke all on ${o.mv} from wb_ws_${ws.toLowerCase().replaceAll('-', '')}'; `
      + `execute 'revoke all on ${o.view} from wb_ws_${ws.toLowerCase().replaceAll('-', '')}'; `
      + `execute 'grant select on ${o.view} to wb_ws_${ws.toLowerCase().replaceAll('-', '')}'; end if; end $do$`,
  );
  return out;
}

/** Delete (§7.2): everything the report owns in the schema, the build-time copies included. Indexes go with their view. */
export function dropSql(o: ReportObjects): string[] {
  return [`drop view if exists ${o.view}`, `drop materialized view if exists ${o.mv}`, `drop materialized view if exists ${o.next}`];
}

/** `GET …/sql`: the generated SELECT and the DDL of a build, for review. */
export function reviewSql(o: ReportObjects, ws: string, select: string, dimensionColumns: readonly string[]): string {
  const stmts = [
    ...createBuildSql(o, select, dimensionColumns),
    `refresh materialized view ${o.next}`,
    `analyze ${o.next}`,
    ...swapSql(o, ws, dimensionColumns),
  ];
  return `-- SELECT\n${select.trim()}\n\n-- BUILD (create, populate, swap)\n${stmts.map((s) => `${s};`).join('\n')}\n`;
}
