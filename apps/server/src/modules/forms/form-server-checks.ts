import { isUuid } from '@wb/types';
// Track O Task 9: the server checks `validateForm` calls (packages/forms `ServerChecks`) and the run-local unique
// re-check, over the real providers: members, link targets (K's row predicate), file uploads, column-bound and
// run-local `unique`, and computed Functions (L's runner, `context: 'form'`).
//
// Security rules kept here (each has a test in forms_validate.int-spec.ts):
// - Every value reaches SQL as a bound parameter; identifiers (schema, table, column) come from the catalog only, and a
//   row predicate is embedded through `predicateSql`, never by string concatenation.
// - Lookups are batched per field and cached per submission (`prefetch` pre-loads the group rows' ids, so a 300-row
//   group costs the same number of queries as a 10-row one).
// - A computed Function's `form` binding holds only the resolved, visible, access-allowed values, never raw extra keys.
import { canonicalJson } from '../idempotency/request-hash';
import { CheckFailure, resolveLinkFilter, linkFilterItems, linkFilterKey, type LinkFilterItem, fieldOptions, fieldRules, OPTION_LABELS_KEY, scrubOptionLabel, sourcedInputs, sourcedOptions, type SourcedOption } from '@wb/forms/logic';
import { passesLegacyChecked } from '../../common/logic/legacy';
import { PlatformError } from '../../common/errors';
import { PanelRulesSchema } from '@wb/types';
import type { FileRef, FormAction, JsonLogic, FormDefinition, FormField, FormRoot, RelatedView, ResolvedAccess, RunStatus, TableMeta } from '@wb/types';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { predicateSql } from '../../common/access/predicate';
import type { RowAccessPort } from '../../common/access/row-access.port';
import type { TenantContext } from '../../common/request-context';
import type { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import type { StorageService } from '../../common/storage/storage.service';
import type { FunctionsService } from '../functions/functions.service';
import type { IntegrationsService } from '../integrations/integrations.service';
import { displayId } from '../rows/row-mapper';
import { compileFilters } from '../rows/query/filter-compiler';
import { isVisible } from '../rows/query/access-scope';
import { validateClauses } from '../rows/query/params';
import { uniqueModeOf } from '../tables/ddl/column-types';
import type { TableCatalog } from '../tables/table-catalog';
import type { ServerChecks, VerificationValue } from '@wb/forms/logic';
import { tableRef as physicalRef } from '../tables/ddl/physical';

/** Most ids a single member/link lookup takes (a `multiple` field is unbounded in the shape check). */
const MAX_LOOKUP_IDS = 500;
/** Most group rows the checks (and prefetch) look at: the validator's own cap when a group has no max_rows. */
const MAX_ROWS = 500;
const MAX_PATH_LENGTH = 1024;
/** Computed-Function invocations one submission may start, all fields and group rows together (each runs a sandboxed worker). */
export const MAX_FUNCTION_CALLS = 50;
/** Distinct member/link ids one submission may look up, all fields and rows together; beyond it the field is an error, never a per-row query. */
export const MAX_TOTAL_IDS = 1000;
/** Items read from one API-sourced option list; a value missing from a longer list is a failed check, never "valid". */
export const MAX_OPTION_ITEMS = 1000;
/** Operation calls one submission may start for API-sourced options (deduplicated by operation + rendered inputs). */
export const MAX_OPTION_CALLS = 20;
const OPTION_REJECTED = 'Not one of the available options';
const OPTION_UNCHECKED = "Couldn't check this value";
const TOO_MANY = 'Too many values';
const NOT_FOUND = 'File not found';
const ANOTHER = 'Already used by another record';
const VERIFY_FAILED = 'Verification failed. Verify again';
const VERIFY_EXPIRED = 'Verification expired. Verify again';
const VERIFY_CHANGED = 'Values changed after verification. Verify again';
const DEFAULT_MAX_AGE_MINUTES = 1440;

export interface ServerCheckDeps {
  db: DbService;
  catalog: TableCatalog;
  rowAccess: RowAccessPort;
  functions: FunctionsService;
  storage: Pick<StorageService, 'objectInfo'>;
  /** Runs an API-sourced option list (`options_source`) as the submitter. */
  integrations: Pick<IntegrationsService, 'execute'>;
}

/** A path the object store can address (the same shape rule as `StorageService`); anything else is simply "no such object". */
// eslint-disable-next-line no-control-regex
const storablePath = (p: string): boolean => p.length > 0 && p.length <= 1024 && !p.startsWith('/') && !p.includes('..') && !/[\u0000-\u001f\u007f\\]/.test(p) && !p.split('/').some((s) => s === '' || s === '.');

/** Most file paths the prefetch looks up (the rest are looked up by file() itself). */
const MAX_PREFETCH_FILES = 100;

/** Concurrent `StorageService.objectInfo` calls per lookup. */
const OBJECT_INFO_CONCURRENCY = 10;

/** `fn` over `items` with at most `limit` in flight; results in input order, the first failure rejects. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      if (failed) return;
      const i = next++;
      try {
        out[i] = await fn(items[i] as T);
      } catch (e) {
        failed = true; // the other workers pull no further items
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** What the checks need of the version being validated. `definition` is the resolved one (column binding and access applied). */
export interface CheckedVersion {
  id: string;
  formId: string;
  definition: FormDefinition;
}

export interface BuildOptions {
  deps: ServerCheckDeps;
  /** The sanitised root (`actor` rebuilt from ctx, `row` limited to the readable columns). */
  root: FormRoot;
  /** Access to the form's own table (null for a form without a table). */
  access: ResolvedAccess | null;
  /** The stored row being edited (raw values by column key), read once by the service; null for a new row or a form without a table. */
  stored: { rowId: string; values: Record<string, unknown> } | null;
  /**
   * The id a NEW row will be written with (the client-chosen create id): a fresh file must have been issued for it.
   * `undefined` = a validation with no row in sight (any recorded row of the table passes; the write re-checks), use
   * `NO_NEW_ROW` when a create has no client id (no upload can match).
   */
  newRowId?: string;
}

/** `newRowId` for a create that carries no client id: no upload record can match it. */
export const NO_NEW_ROW = '00000000-0000-0000-0000-000000000000';

export type BuiltChecks = ServerChecks & {
  /** Pre-loads member/link/file lookups for the group rows of `input` (one query per field, not per row). */
  prefetch(input: Record<string, unknown>): Promise<void>;
};

/**
 * A field or section shows when it has no `visible_if` or the rule passes. Only computed Functions read visibility here, and
 * a rule that errors at runtime (logged, A11) must not silently drop fields from the Function's inputs: the value is
 * not computed (a `CheckFailure`), as before.
 */
export const visibleIf = (rule: unknown, scope: unknown): boolean => {
  if (rule == null) return true;
  const r = passesLegacyChecked(rule, scope, { dialect: 'forms' });
  if (r.errored) throw new CheckFailure("Couldn't compute this value");
  return r.passed;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** The unique index's comparison: `lower(btrim(x))` (btrim trims spaces only). */
export const normalizeUnique = (v: unknown): string => String(v).replace(/^ +| +$/g, '').toLowerCase();

interface Target {
  meta: TableMeta;
  access: ResolvedAccess;
}

/** A field's `rules.table` resolved to an id (key or id accepted, Q2); archived and foreign tables never resolve. */
async function resolveTableId(run: <T>(fn: (tx: Transaction<DB>) => Promise<T>) => Promise<T>, ws: string, ref: string): Promise<string | null> {
  const rows = isUuid(ref)
    ? (await run((tx) => sql<{ id: string }>`select id from public.data_tables where workspace_id = ${ws}::uuid and archived_at is null and id = ${ref}::uuid`.execute(tx))).rows
    : (await run((tx) => sql<{ id: string }>`select id from public.data_tables where workspace_id = ${ws}::uuid and archived_at is null and key = ${ref}`.execute(tx))).rows;
  return rows[0]?.id ?? null;
}

interface IdCache {
  ok: Set<string>;
  seen: Set<string>;
}
const newCache = (): IdCache => ({ ok: new Set(), seen: new Set() });

/** Every value at `key` in the group rows of `input` for fields of `types`, within the row caps. */
function groupValues(definition: FormDefinition, input: Record<string, unknown>, types: string[]): { field: FormField; value: unknown }[] {
  const out: { field: FormField; value: unknown }[] = [];
  for (const sec of definition.sections ?? []) {
    for (const f of sec.fields ?? []) {
      if (f.type !== 'group') continue;
      const rows = input[f.key];
      if (!Array.isArray(rows)) continue;
      const max = fieldRules(f).max_rows;
      if (rows.length > (max ?? MAX_ROWS) || rows.length > MAX_ROWS) continue; // no hook runs past the caps
      for (const row of rows) {
        if (!isObject(row)) continue;
        for (const sub of f.fields ?? []) if (types.includes(sub.type)) out.push({ field: sub, value: row[sub.key] });
      }
    }
  }
  return out;
}

const asIds = (v: unknown): string[] => {
  const one = (x: unknown) => (isObject(x) && typeof x.id === 'string' ? x.id : x);
  const list = Array.isArray(v) ? v.map(one) : [one(v)];
  return list.filter((x): x is string => isUuid(x));
};

/**
 * The form-value scope a Function binding may see: values of visible fields only (a field access hides has
 * `visible_if: false` in the resolved definition), never a raw submitted key that is not a field, and group rows cut
 * down to their own visible sub-fields. Computed values in `scope` are the overlay's, so they are already resolved.
 */
export function pickVisible(fields: FormField[], source: unknown, scope: Record<string, unknown>, skip: FormField): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObject(source)) return out;
  for (const f of fields) {
    if (f === skip || f.type === 'display' || f.type === 'panel' || !Object.hasOwn(source, f.key) || !visibleIf(f.visible_if, scope)) continue;
    const v = source[f.key];
    if (f.type === 'group') {
      out[f.key] = Array.isArray(v)
        ? v.slice(0, MAX_ROWS).map((row) => pickVisible(f.fields ?? [], row, { ...scope, item: row }, skip))
        : [];
    } else out[f.key] = v;
  }
  return out;
}

export function buildServerChecks(
  tx: Transaction<DB> | null,
  ctx: TenantContext,
  version: CheckedVersion,
  table: TableMeta | null,
  opts: BuildOptions,
): BuiltChecks {
  const { deps, root, access, stored, newRowId } = opts;
  const ws = ctx.workspaceId;
  const actorId = ctx.actor.userId;
  /** In the caller's transaction, or (validateSubmission) a short one of its own: no transaction is held across a Function run. */
  const run = <T>(fn: (t: Transaction<DB>) => Promise<T>): Promise<T> => (tx ? fn(tx) : deps.db.withTenant(ctx, fn));
  const rowId = stored?.rowId ?? null;
  let lookedUp = 0; // distinct member/link ids looked up so far
  let idsOverCap = false; // prefetch saw more distinct ids than the cap
  let functionCalls = 0;
  let optionCalls = 0; // operation calls started for API-sourced options in this submission
  const optionLists = new Map<string, Promise<{ items: SourcedOption[]; truncated: boolean }>>();
  const spendIds = (n: number): void => {
    if (idsOverCap || lookedUp + n > MAX_TOTAL_IDS) throw new CheckFailure(TOO_MANY);
    lookedUp += n;
  };
  const definition = version.definition;
  const sections = definition.sections ?? [];

  // ---------------------------------------------------------------------------------------------- members
  const memberCaches = new Map<string, IdCache>();
  async function member(ids: string[], roles: string[] | undefined): Promise<Set<string>> {
    if (ids.length > MAX_LOOKUP_IDS) throw new CheckFailure('Too many values');
    const wanted = roles && roles.length > 0 ? [...new Set(roles)].sort() : null;
    const key = wanted ? wanted.join('\u0000') : '';
    let cache = memberCaches.get(key);
    if (!cache) memberCaches.set(key, (cache = newCache()));
    const missing = [...new Set(ids)].filter((id) => !cache.seen.has(id));
    if (missing.length > 0) {
      spendIds(missing.length);
      const found = await run((t) =>
        sql<{ user_id: string }>`
          select m.user_id from public.workspace_members m
          where m.workspace_id = ${ws}::uuid and m.user_id = any(${missing}::uuid[]) and m.status = 'active'
            and (${wanted === null}::boolean or m.role = any(${wanted ?? []}::text[]) or m.role_keys && ${wanted ?? []}::text[])`.execute(t),
      );
      for (const id of missing) cache.seen.add(id);
      for (const r of found.rows) cache.ok.add(r.user_id);
    }
    return new Set(ids.filter((id) => cache.ok.has(id)));
  }

  // ---------------------------------------------------------------------------------------------- links
  const targets = new Map<string, Promise<Target | null>>();
  function targetOf(tableRef: string): Promise<Target | null> {
    let p = targets.get(tableRef);
    if (!p) {
      // Only "no such table / not viewable" is a definitive answer (cached). Any other failure is transient: it is
      // rethrown (a check error) and forgotten, so the next lookup asks again.
      p = (async () => {
        try {
          const id = table?.table.id === tableRef ? tableRef : await resolveTableId(run, ws, tableRef);
          if (id === null) return null;
          const meta = await run((t) => deps.catalog.load(t, id, { workspaceId: ws }));
          if (meta.table.archivedAt !== null) return null;
          const acc = await deps.rowAccess.effectiveAccess(ctx, id);
          return acc.actions.includes('view') ? { meta, access: acc } : null;
        } catch (e) {
          if (e instanceof PlatformError && e.code === 'not_found') return null;
          targets.delete(tableRef);
          throw e;
        }
      })();
      targets.set(tableRef, p);
    }
    return p;
  }
  const linkCaches = new Map<string, IdCache>();
  const COULDNT_CHECK = "Couldn't check this value";
  /**
   * The ids of `tableRef` rows the submitter can view and (with a `link_filter`) that match it. The filter is compiled to bound
   * SQL over columns the submitter reads in clear; a column that is missing, hidden or masked for them refuses every id (the same
   * answer as an invisible row), and a filter shape the compiler doesn't support throws (never ignored). An id the server's own
   * copy already holds in this field (`at`) skips the filter, so an unchanged link survives an edit after the data moved on.
   */
  async function link(tableRef: string, ids: string[], filter?: JsonLogic, at?: { field: FormField; path: string }): Promise<Set<string>> {
    if (ids.length > MAX_LOOKUP_IDS) throw new CheckFailure('Too many values');
    if (filter === undefined) return linkLookup(tableRef, ids, undefined);
    const items = linkFilterItems(filter);
    if (items === null) throw new CheckFailure(COULDNT_CHECK);
    const kept = at ? ids.filter((id) => holds(at.field, id, at.path)) : [];
    const fresh = ids.filter((id) => !kept.includes(id));
    const ok = new Set<string>();
    if (kept.length > 0) for (const id of await linkLookup(tableRef, kept, undefined)) ok.add(id);
    if (fresh.length > 0) for (const id of await linkLookup(tableRef, fresh, items, linkFilterKey(filter))) ok.add(id);
    return ok;
  }
  async function linkLookup(tableRef: string, ids: string[], items: LinkFilterItem[] | undefined, filterKey = ''): Promise<Set<string>> {
    const target = await targetOf(tableRef);
    if (target === null) return new Set();
    if (items !== undefined) {
      const clauses = items.flatMap((i) => ('any' in i ? i.any : [i]));
      const readable = (key: string) => {
        const c = target.meta.columnsByKey.get(key);
        return !!c && !c.isSystem && !c.deletedAt && isVisible(target.access.columns, key);
      };
      if (!clauses.every((c) => readable(c.column))) return new Set();
      // op and value against the column type (a text value for a number column, `==` on a checkbox): refused as unchecked, never a SQL error
      try {
        validateClauses(target.meta, items, target.access.columns);
      } catch (e) {
        if (e instanceof PlatformError) throw new CheckFailure(COULDNT_CHECK);
        throw e;
      }
    }
    const key = `${target.meta.table.id}\u0000${filterKey}`;
    let cache = linkCaches.get(key);
    if (!cache) linkCaches.set(key, (cache = newCache()));
    const missing = [...new Set(ids)].filter((id) => !cache.seen.has(id));
    if (missing.length > 0) {
      spendIds(missing.length);
      const view = target.access.rowPredicate.view ?? null;
      const ref = physicalRef(target.meta);
      const extra = items === undefined ? sql`true` : sql`${compileFilters(target.meta, items, { tz: 'UTC', now: new Date(), alias: 'r' })}`;
      const found = await run((t) =>
        sql<{ id: string }>`
          select r.id from ${ref.rel} r
          where ${ref.guard} and r.id = any(${missing}::uuid[]) and r.archived_at is null and ${view ? predicateSql(view) : sql`true`} and ${extra}`.execute(t),
      );
      for (const id of missing) cache.seen.add(id);
      for (const r of found.rows) cache.ok.add(r.id);
    }
    return new Set(ids.filter((id) => cache.ok.has(id)));
  }

  // ---------------------------------------------------------------------------------------------- files
  interface StoredFile {
    size: number | null;
    mime: string | null;
    /** The `row_file_uploads` record of the path (null when A's upload-url never issued it). */
    upload: { tableId: string; rowId: string; columnId: string } | null;
  }
  const infos = new Map<string, StoredFile | null>();
  async function loadInfos(paths: string[]): Promise<void> {
    const missing = [...new Set(paths)].filter((p) => !infos.has(p));
    if (missing.length === 0) return;
    // The recorded size and type come from the object store (never the submission); an absent object has no info.
    // Storage calls run outside any DB transaction. Only the upload record is read in SQL.
    // An object without a Content-Type makes objectInfo throw 'malformed response': that is "no usable file", not a failure.
    const info = async (path: string): Promise<{ size: number; mime: string } | null> => {
      if (!storablePath(path)) return null;
      try {
        return await deps.storage.objectInfo('table-files', path);
      } catch (e) {
        if (e instanceof Error && e.message.includes('malformed response')) return null;
        throw e;
      }
    };
    const stored = await mapLimit(missing, OBJECT_INFO_CONCURRENCY, info);
    const present = missing.filter((_, i) => stored[i] !== null);
    const records =
      present.length === 0
        ? []
        : (
            await run((t) =>
              sql<{ path: string; table_id: string; row_id: string; column_id: string }>`
                select u.path, u.table_id, u.row_id, u.column_id from public.row_file_uploads u
                where u.workspace_id = ${ws}::uuid and u.path = any(${present}::text[])`.execute(t),
            )
          ).rows;
    const recordOf = new Map(records.map((r) => [r.path, r]));
    missing.forEach((path, i) => {
      const info = stored[i];
      if (!info) return infos.set(path, null);
      const u = recordOf.get(path);
      infos.set(path, { size: info.size, mime: info.mime, upload: u ? { tableId: u.table_id, rowId: u.row_id, columnId: u.column_id } : null });
    });
  }
  const workspacePrefix = `${ws}/`;
  const underWorkspace = (p: string) => p.startsWith(workspacePrefix) && p.length <= MAX_PATH_LENGTH;
  /** File refs the STORED row already holds in a field's column: kept whoever uploaded them (never the caller's claim). */
  function currentRefs(field: FormField): Map<string, FileRef> {
    const v = field.column !== undefined ? stored?.values[field.column] : undefined;
    const out = new Map<string, FileRef>();
    if (Array.isArray(v)) for (const x of v) if (isObject(x) && typeof x.path === 'string') out.set(x.path, x as unknown as FileRef);
    return out;
  }
  /**
   * A new file counts only if (a) it sits under `<ws>/<table>/` of the form's table (and, when the row being written is
   * known, under that row's own folder), (b) `row_file_uploads` holds a record for the path (issued by A's file-column
   * upload-url) for THIS field's bound column and this row, and (c) Storage recorded a size and type. `max_size_mb` and
   * `accept` are checked against the recorded values, and the returned refs carry them (the submitted size/mime are
   * never kept). A ref the stored row already holds is kept as stored. Every failure is the same generic NOT_FOUND.
   * Known limit: the upload record has no actor (Storage's owner is null for secret-key signed uploads), so another member
   * who learned the exact path of a not-yet-used upload could reuse it; proposal for Track A: an actor column on
   * `row_file_uploads`, compared here.
   */
  async function file(refs: FileRef[], field: FormField): Promise<string | FileRef[] | null> {
    const current = currentRefs(field);
    const fresh = refs.filter((r) => !current.has(r.path));
    const col = field.column !== undefined ? table?.columnsByKey.get(field.column) : undefined;
    if (fresh.length > 0) {
      if (!table || !col) return NOT_FOUND;
      const tablePrefix = `${ws}/${table.table.id}/`.toLowerCase();
      if (fresh.some((r) => !underWorkspace(r.path) || r.path.includes('..') || !r.path.toLowerCase().startsWith(tablePrefix))) return NOT_FOUND;
      // one field never gets more new files than it allows: bounds the storage lookups below
      if (fresh.length > (fieldRules(field).max_files ?? 1)) return NOT_FOUND;
      await loadInfos(fresh.map((r) => r.path));
    }
    const rules = fieldRules(field);
    // the row being written: the stored row, or the client-chosen id of a create; null = a validation with no row yet (any recorded row)
    const wantRow = (rowId ?? newRowId)?.toLowerCase() ?? null;
    const out: FileRef[] = [];
    for (const r of refs) {
      const kept = current.get(r.path);
      if (kept) {
        out.push({ path: kept.path, name: r.name, size: kept.size, mime: kept.mime });
        continue;
      }
      const info = infos.get(r.path);
      const up = info?.upload;
      if (!info || !table || !col || !up || info.size === null || info.mime === null) return NOT_FOUND;
      if (up.tableId.toLowerCase() !== table.table.id.toLowerCase() || up.columnId.toLowerCase() !== col.id.toLowerCase()) return NOT_FOUND;
      if (wantRow !== null ? up.rowId.toLowerCase() !== wantRow : false) return NOT_FOUND;
      if (rules.max_size_mb !== undefined && info.size / 1048576 > rules.max_size_mb) return 'File is too large';
      if (rules.accept && rules.accept.length > 0 && !rules.accept.some((pre) => (info.mime as string).startsWith(pre))) return 'File type not allowed';
      out.push({ path: r.path, name: r.name, size: info.size, mime: info.mime });
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------------- unique
  async function readableDisplayId(tableId: string, rid: string): Promise<string | null> {
    const target = await targetOf(tableId);
    if (target === null) return null;
    const view = target.access.rowPredicate.view ?? null;
    const ref = physicalRef(target.meta);
    const r = await run((t) =>
      sql<{ row_no: string }>`
        select r.row_no from ${ref.rel} r
        where ${ref.guard} and r.id = ${rid}::uuid and ${view ? predicateSql(view) : sql`true`}`.execute(t),
    );
    return r.rows[0] ? displayId(target.meta.table.recordPrefix, Number(r.rows[0].row_no)) : null;
  }

  async function uniqueColumn(field: FormField, value: unknown): Promise<string | null> {
    const col = table?.columnsByKey.get(field.column as string);
    if (!table || !col || !access) return null;
    const current = stored?.values[col.key];
    // unchanged: the row holds it already (compared as the column's unique index does: normalised for ci_trim, raw for exact)
    const unchanged = (a: unknown, b: unknown) => (uniqueModeOf(col.type) === 'ci_trim' ? normalizeUnique(a) === normalizeUnique(b) : a === b);
    if (current !== undefined && current !== null && unchanged(current, value)) return null;
    const view = access.actions.includes('view') ? (access.rowPredicate.view ?? null) : undefined;
    const readable = view === undefined ? sql`false` : view ? predicateSql(view) : sql`true`;
    // The same comparison as the column's unique index (RowWriter.assertUniqueWhileBuilding): both sides through
    // lower(btrim(..)) for ci_trim types, the plain typed column for exact ones (select options, numbers, ...).
    const c = sql.id(col.physicalName) as RawBuilder<unknown>;
    const mode = uniqueModeOf(col.type);
    if (mode === null) return null;
    const same = mode === 'ci_trim' ? sql`lower(btrim(${c})) = lower(btrim(${String(value)}::text))` : sql`${c} = ${value}`;
    const ref = physicalRef(table);
    const hit = await run((t) =>
      sql<{ row_no: string; readable: boolean }>`
        select r.row_no, ${readable} as readable
        from ${ref.rel} r
        where ${ref.guard} and ${same}
          ${rowId ? sql`and r.id <> ${rowId}::uuid` : sql``}
        order by 2 desc limit 1`.execute(t),
    );
    const row = hit.rows[0];
    if (!row) return null;
    return row.readable ? `Already used by ${displayId(table.table.recordPrefix, Number(row.row_no))}` : ANOTHER;
  }

  const storeAt = definition.settings?.store_at ?? null;
  async function uniqueRunLocal(path: string, value: unknown): Promise<string | null> {
    const wf = root.workflow?.id;
    if (!isUuid(wf)) return null;
    const runId = root.run?.id;
    const parts = [...(storeAt ? [storeAt] : []), ...path.split('.')];
    const hit = await run((t) =>
      sql<{ table_id: string | null; row_id: string | null }>`
        select r.table_id, r.row_id from public.workflow_runs r
        where r.workspace_id = ${ws}::uuid and r.workflow_id = ${wf}::uuid
          ${isUuid(runId) ? sql`and r.id <> ${runId}::uuid` : sql``}
          and lower(btrim(r.context #>> ${parts}::text[])) = lower(btrim(${String(value)}::text))
        limit 1`.execute(t),
    );
    const row = hit.rows[0];
    if (!row) return null;
    const shown = row.table_id && row.row_id ? await readableDisplayId(row.table_id, row.row_id).catch(() => null) : null;
    return shown ? `Already used by ${shown}` : ANOTHER;
  }

  async function unique(field: FormField, path: string, value: unknown): Promise<string | null> {
    if (value === undefined || value === null) return null;
    return field.column !== undefined ? uniqueColumn(field, value) : uniqueRunLocal(path, value);
  }

  // ---------------------------------------------------------------------------------------------- computed Functions
  const runNos = new Map<string, number | null>();
  async function runView(): Promise<{ id: string; runNo: number; state: string | null; status: RunStatus; context: Record<string, unknown> } | undefined> {
    const r = root.run;
    if (!r || !isUuid(r.id)) return undefined;
    if (!runNos.has(r.id)) {
      const row = await run((t) => sql<{ run_no: string }>`select run_no from public.workflow_runs where workspace_id = ${ws}::uuid and id = ${r.id}::uuid`.execute(t));
      runNos.set(r.id, row.rows[0] ? Number(row.rows[0].run_no) : null);
    }
    const runNo = runNos.get(r.id);
    return runNo == null ? undefined : { id: r.id, runNo, state: r.state, status: r.status as RunStatus, context: isObject(r.context) ? r.context : {} };
  }

  async function computeFunction(field: FormField, scope: Record<string, unknown>): Promise<unknown> {
    const ref = fieldRules(field).function;
    if (!ref) return null;
    if (functionCalls >= MAX_FUNCTION_CALLS) throw new CheckFailure("Couldn't compute this value");
    functionCalls++;
    try {
      // Which fields does `scope.form` (and `scope.item`) legitimately hold? Only the definition's own visible ones.
      const topFields = sections.filter((s) => visibleIf(s.visible_if, scope)).flatMap((s) => s.fields ?? []);
      const group = topFields.find((f) => f.type === 'group' && (f.fields ?? []).includes(field));
      const form = pickVisible(topFields, scope.form, scope, field);
      if (group) form.item = pickVisible(group.fields ?? [], scope.item, scope, field);
      const bindingText = JSON.stringify(ref.bindings ?? []);
      const usesRow = ref.bindings.some((b) => b.kind === 'row') || bindingText.includes('row.');
      const result = await deps.functions.invoke(ctx, ref, {
        context: 'form',
        env: {
          form,
          run: await runView(),
          ...(usesRow && table && rowId ? { row: { tableId: table.table.id, rowId } } : {}),
        },
        ...(rowId && table ? { rowRef: { tableId: table.table.id, rowId } } : {}),
      });
      if (!result.ok) throw new CheckFailure("Couldn't compute this value");
      return result.output;
    } catch (e) {
      throw e instanceof CheckFailure ? e : new CheckFailure("Couldn't compute this value");
    }
  }

  // ---------------------------------------------------------------------------------------------- verification
  /**
   * Re-checks the logged call behind a verification value (six rules). Rules 1-4 (same workspace, this operation, this
   * actor, ok) are in the WHERE, so a call that is missing, foreign or another actor's is one indistinguishable "failed";
   * only the caller's own fresh-or-stale call reveals "expired" / "changed". The value is never trusted beyond its call_id.
   */
  async function verification(
    field: FormField,
    value: VerificationValue,
    renderedInputs: unknown,
  ): Promise<{ ok: true; value: VerificationValue } | { ok: false; message: string }> {
    const fail = (message: string) => ({ ok: false as const, message });
    const callId = isObject(value) ? value.call_id : undefined;
    if (!isUuid(callId) || actorId === null) return fail(VERIFY_FAILED);
    const rules = fieldRules(field);
    const operation = typeof rules.operation === 'string' ? rules.operation : '';
    const configured = rules.max_age_minutes;
    const maxAge = typeof configured === 'number' && Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_AGE_MINUTES;
    const found = await run((t) =>
      sql<{ inputs: unknown; created_at: Date | string; fresh: boolean }>`
        select c.inputs, c.created_at, c.created_at >= now() - (${maxAge}::double precision * interval '1 minute') as fresh
        from public.integration_calls c
        where c.workspace_id = ${ws}::uuid and c.id = ${callId}::uuid
          and c.connector_key || '.' || c.operation_key = ${operation}
          and c.actor_id = ${actorId}::uuid and c.ok = true`.execute(t),
    );
    const row = found.rows[0];
    if (!row) return fail(VERIFY_FAILED);
    if (!row.fresh) return fail(VERIFY_EXPIRED);
    if (canonicalJson(row.inputs) !== canonicalJson(renderedInputs)) return fail(VERIFY_CHANGED);
    return { ok: true, value: { call_id: callId, ok: true, at: new Date(row.created_at).toISOString() } };
  }

  // ---------------------------------------------------------------------------------------------- API-sourced options
  /**
   * `options_source` re-check (CE-O7 / G3): the value must be one the source offers NOW, and its label is snapshotted. Runs the
   * operation as the submitter (a user; a service, workflow or missing identity fails closed: no elevated identity), read-only,
   * with the inputs rendered by the picker's own renderer (`sourcedInputs`); a `search_input` value is bound into that one input as data.
   * Any failure (refused, rate limited, not read-only, timeout, unreadable output, too many calls, a list cut at MAX_OPTION_ITEMS
   * without the value) is `CheckFailure("Couldn't check this value")`. One exception: a value equal to the value AND label
   * stored on THIS run (`run.context.__labels[path]`, a list of {v, l} pairs read server-side from the run, never from the submission) is kept without a call.
   */
  async function option(field: FormField, value: string | number, scope: Record<string, unknown>, path: string): Promise<{ ok: true; label: string } | { ok: false; message: string }> {
    const src = fieldRules(field).options_source;
    if (!isObject(src) || typeof src.operation !== 'string' || src.operation === '') throw new CheckFailure(OPTION_UNCHECKED);
    const stored = (root.run?.context as Record<string, unknown> | undefined)?.[OPTION_LABELS_KEY];
    const prior = isObject(stored) && Object.hasOwn(stored, path) ? stored[path] : undefined;
    const kept = Array.isArray(prior) ? prior.find((e) => isObject(e) && typeof e.v === 'string' && typeof e.l === 'string' && e.v === String(value)) : undefined;
    if (kept) return { ok: true, label: kept.l as string };
    // No run, or a value the run has no label for (rows forms, row-bound start forms, prefill from a column): an unchanged value the STORED row
    // holds is not re-checked, so an API outage or a delisted value cannot refuse an unrelated edit. No label is snapshotted for it ('').
    if (holds(field, value, path)) return { ok: true, label: '' };
    // only a signed-in user may spend the user's own access; anyone else is not checked at all
    if (ctx.actor.kind !== 'user' || actorId === null) throw new CheckFailure(OPTION_UNCHECKED);
    const searched = typeof src.search_input === 'string' && src.search_input !== '';
    const inputs = sourcedInputs(src.inputs, scope, searched ? (src.search_input as string) : undefined, searched ? String(value) : '');
    const key = canonicalJson({ operation: src.operation, inputs });
    let list = optionLists.get(key);
    if (!list) {
      if (optionCalls >= MAX_OPTION_CALLS) throw new CheckFailure(OPTION_UNCHECKED);
      optionCalls++;
      list = (async () => {
        const res = await deps.integrations.execute(ctx, { operation: src.operation as string, inputs, context: 'options', requireReadOnly: true });
        if (!res.ok) throw new CheckFailure(OPTION_UNCHECKED);
        const all = sourcedOptions(src as never, res.output);
        return { items: all.slice(0, MAX_OPTION_ITEMS), truncated: all.length > MAX_OPTION_ITEMS };
      })();
      optionLists.set(key, list);
      list.catch(() => optionLists.delete(key)); // a failure is not cached for the rest of the submission
    }
    const { items, truncated } = await list;
    const hit = items.find((o) => String(o.value) === String(value));
    if (!hit) {
      if (truncated) throw new CheckFailure(OPTION_UNCHECKED);
      return { ok: false, message: OPTION_REJECTED };
    }
    return { ok: true, label: scrubOptionLabel(hit.label) || scrubOptionLabel(String(hit.value)) };
  }

  /**
   * A retired (`archived`) static choice may only be kept, never newly chosen (CE-O7 G2): refused unless the STORED row (read by the
   * service, never the submission) holds this value in this field. A field with no column, a new row and a group row hold nothing.
   */
  function retired(field: FormField, value: string | number, scope: Record<string, unknown>, path: string): boolean {
    const opt = fieldOptions(fieldRules(field), scope).find((o) => String(o.value) === String(value));
    if (!opt?.archived) return false;
    return !holds(field, value, path);
  }

  /**
   * Does the server's own copy already hold `value` in this TOP-LEVEL field (`path === field.key`; a group sub-field never matches): the stored row's
   * bound column, or the run's context where this form writes the field (`settings.store_at` when set, else the context root)?
   */
  function holds(field: FormField, value: string | number, path: string): boolean {
    if (path !== field.key) return false;
    // a link cell reads as a LinkRef (`{id, title}`): it holds its id
    const one = (h: unknown): boolean => (isObject(h) ? typeof h.id === 'string' && h.id === String(value) : (typeof h === 'string' || typeof h === 'number') && String(h) === String(value));
    const has = (held: unknown): boolean => (Array.isArray(held) ? held.some(one) : one(held));
    if (field.column !== undefined && has(stored?.values[field.column])) return true;
    if (field.key === OPTION_LABELS_KEY) return false;
    let at: unknown = root.run?.context;
    if (storeAt !== null) at = isObject(at) && Object.hasOwn(at, storeAt) ? at[storeAt] : undefined;
    return isObject(at) && Object.hasOwn(at, field.key) && has(at[field.key]);
  }

  // ---------------------------------------------------------------------------------------------- prefetch
  async function prefetch(input: Record<string, unknown>): Promise<void> {
    // More distinct ids than the cap: member/link hooks then refuse instead of querying row by row.
    const distinct = new Set<string>();
    for (const { value } of groupValues(definition, input, ['member', 'link'])) for (const id of asIds(value)) distinct.add(id);
    if (distinct.size > MAX_TOTAL_IDS) {
      idsOverCap = true;
      return;
    }
    // Warm the caches from the group rows; a failure here only means the hooks look the ids up themselves.
    try {
      for (const [type, walk] of [
        ['member', async (fs: { field: FormField; value: unknown }[]) => {
          const byRoles = new Map<string, { roles: string[] | undefined; ids: Set<string> }>();
          for (const { field, value } of fs) {
            const roles = fieldRules(field).roles;
            const k = (roles ?? []).join('\u0000');
            const e = byRoles.get(k) ?? { roles, ids: new Set<string>() };
            for (const id of asIds(value)) e.ids.add(id);
            byRoles.set(k, e);
          }
          for (const e of byRoles.values()) if (e.ids.size > 0 && e.ids.size <= MAX_LOOKUP_IDS) await member([...e.ids], e.roles);
        }],
        ['link', async (fs: { field: FormField; value: unknown }[]) => {
          // by (table, resolved filter): a filtered group costs one lookup per distinct filter, not one per row
          const byTable = new Map<string, { ref: string; filter: JsonLogic | undefined; ids: Set<string> }>();
          for (const { field, value } of fs) {
            const rules = fieldRules(field);
            const ref = rules.table;
            if (typeof ref !== 'string' || ref === '') continue;
            const filter = rules.link_filter === undefined ? undefined : resolveLinkFilter(rules.link_filter, input);
            const k = `${ref}\u0000${linkFilterKey(filter)}`;
            const e = byTable.get(k) ?? { ref, filter, ids: new Set<string>() };
            for (const id of asIds(value)) e.ids.add(id);
            byTable.set(k, e);
          }
          for (const e of byTable.values()) {
            if (e.ids.size === 0 || e.ids.size > MAX_LOOKUP_IDS) continue;
            try {
              await link(e.ref, [...e.ids], e.filter);
            } catch {
              /* the hook repeats the lookup it needs */
            }
          }
        }],
        ['file', async (fs: { field: FormField; value: unknown }[]) => {
          // Only paths file() would itself look up: a column-bound field, under `<ws>/<table>/`, no traversal, not already held; capped.
          if (!table || actorId === null) return;
          const tablePrefix = `${ws}/${table.table.id}/`.toLowerCase();
          const paths = new Set<string>();
          for (const { field, value } of fs) {
            const col = field.column !== undefined ? table.columnsByKey.get(field.column) : undefined;
            if (!col || !Array.isArray(value)) continue;
            const held = currentRefs(field);
            for (const v of value) {
              if (paths.size >= MAX_PREFETCH_FILES) break;
              if (isObject(v) && typeof v.path === 'string' && !held.has(v.path) && underWorkspace(v.path) && storablePath(v.path) && v.path.toLowerCase().startsWith(tablePrefix)) paths.add(v.path);
            }
          }
          if (paths.size > 0) await loadInfos([...paths]);
        }],
      ] as const) {
        await walk(groupValues(definition, input, [type]));
      }
    } catch {
      /* the hooks repeat the lookups they need */
    }
  }

  return { member, link, file, unique, computeFunction, verification, option, retired, prefetch };
}

/**
 * Save-time check of one `panel` field's source against the bound table (the form check never reads data):
 * a `link` source names a live link column of the table, a `view` source names a related view placed on `step_form`,
 * an `action` source names an action of the form. Returns an error message, or null when the source is fine (or the
 * field is not a panel).
 */
export function checkPanelSource(
  field: Pick<FormField, 'type' | 'rules'>,
  table: Pick<TableMeta, 'columnsByKey'> | null,
  relatedViews: readonly Pick<RelatedView, 'key' | 'placements'>[],
  actions: readonly Pick<FormAction, 'id'>[],
): string | null {
  if (field.type !== 'panel') return null;
  const parsed = PanelRulesSchema.safeParse(field.rules ?? {});
  if (!parsed.success) return 'A panel needs a valid source';
  const source = parsed.data.source;
  switch (source.kind) {
    case 'link': {
      if (!table) return 'Panel source: a link source needs a form bound to a table';
      const col = table.columnsByKey.get(source.column);
      return col && col.deletedAt === null && col.type === 'link' ? null : `Panel source: "${source.column}" is not a link column of the table`;
    }
    case 'view': {
      const view = relatedViews.find((v) => v.key === source.view);
      if (!view) return `Panel source: the table has no related view "${source.view}"`;
      return view.placements.includes('step_form') ? null : `Panel source: related view "${source.view}" is not placed on step_form`;
    }
    case 'action':
      return actions.some((a) => a.id === source.action) ? null : `Panel source: the form has no action "${source.action}"`;
  }
}

/** `checkPanelSource` over every panel of a (stored) definition, as form-check problems. */
export function panelProblems(definition: unknown, table: Pick<TableMeta, 'columnsByKey' | 'table'> | null): { path: string; message: string }[] {
  const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!rec(definition) || !Array.isArray(definition.sections)) return [];
  const views = ((table?.table.settings as { relatedViews?: RelatedView[] } | undefined)?.relatedViews ?? []) as RelatedView[];
  const actions = Array.isArray(definition.actions) ? (definition.actions as { id: string }[]) : [];
  const out: { path: string; message: string }[] = [];
  definition.sections.forEach((sec, si) => {
    const fields = rec(sec) && Array.isArray(sec.fields) ? sec.fields : [];
    fields.forEach((f, fi) => {
      if (!rec(f) || f.type !== 'panel') return;
      if (!rec(f.rules) || f.rules.source === undefined) return; // the definition schema already reports a panel with no source
      const message = checkPanelSource({ type: 'panel', rules: f.rules as FormField['rules'] }, table, views, actions);
      if (message) out.push({ path: `sections.${si}.fields.${fi}.rules.source`, message });
    });
  });
  return out;
}
