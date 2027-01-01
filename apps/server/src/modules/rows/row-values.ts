import { type CellValue, FILE_LIMITS, type FileRef, isMimeAllowed, isPhotoMime, type PhotoChecklistValue, type PhotoRef, type RowOrigin, type RowValuesInput, type TableMeta, validateCell } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { predicateSql } from '../../common/access/predicate';
import type { RowAccessPort } from '../../common/access/row-access.port';
import type { TenantContext } from '../../common/request-context';
import type { StorageService } from '../../common/storage/storage.service';
import type { DB } from '../../db/schema.generated';
import { isEngineType } from '../tables/ddl/column-types';
import { tableRef } from '../tables/ddl/physical';
import type { PhysicalColumnDTO, TableCatalog } from '../tables/table-catalog';

/** Mirrors `validateCell`'s (unexported) `CellResult` shape. */
type CellResult = { ok: true; value: CellValue } | { ok: false; message: string };

// Task 11: per-cell validation and coercion for a row write, layered over `validateCell` (pure, @wb/types). This file
// does the impure parts `validateCell` cannot: unknown/deleted keys, the status column's origin/runId gate, member
// and link existence checks (I/O), the currency magnitude bound, and (insert only) defaults and required-after-
// defaults. Uniqueness is NOT checked here: it is enforced by the database's `ux_<id>` index and mapped to a
// friendly message by `row-writer.ts` when the insert/update statement violates it (checking it here too would just
// race the real constraint).

type ValidatedCells = Record<string /* physical column name */, unknown>;
export type ValidateResult = { ok: true; cells: ValidatedCells } | { ok: false; errors: Record<string, string> };

export interface ValidateOptions {
  mode: 'insert' | 'update';
  origin: RowOrigin;
  /** `opts.runId` of the write (RowWriteOptions): a status column is writable only with origin 'workflow' and this set. */
  runId?: string;
  /**
   * Task 12: when given, a link column's target row must also satisfy the TARGET table's `rowPredicate.view` (not
   * just exist), else "Row not found" — same message either way, so an invisible row never distinguishes itself
   * from a missing one. Omitted only by `row-values.spec.ts`'s plain-existence unit tests, which fall back to a
   * bare existence check (unit tests have no `ROW_ACCESS` to call); `RowWriter` always supplies it.
   */
  linkAccess?: { ctx: TenantContext; rowAccess: RowAccessPort };
  /** Loads a link target's meta (stored names + schema version) for the existence / visibility check; required to validate a link cell. */
  catalog?: Pick<TableCatalog, 'load'>;
  /**
   * Task 15: the write's target row id (RowWriter resolves it up-front, insert or update, so a file path can be
   * checked against the row's own folder before the row exists) and the `StorageService` for `objectInfo` lookups.
   * `currentRec` (update only) is the row's CURRENT raw record: a `FileRef.path` already present in the cell's
   * existing value is trusted as-is (no storage round trip, and its stored `size`/`mime` win over whatever the
   * caller resent for it); every OTHER path is looked up fresh. Omitted only by `row-values.spec.ts`'s unit tests
   * that do not exercise `file` columns — `RowWriter` always supplies it.
   */
  file?: { rowId: string; storage: Pick<StorageService, 'objectInfo'>; currentRec?: Record<string, unknown> | null };
  /**
   * T11b (migration only): answers this one transaction already found positive, so a repeated member or link target is not asked again.
   * Only a positive answer is ever kept.
   */
  memo?: { linkOk: Set<string>; memberOk: Set<string> };
}

/** `numeric(18,2)`: values at or above this magnitude cannot round to an absolute value less than 10^16 (22003). */
export const CURRENCY_MAX_ABS = 1e16;

/** The scale of a currency column's storage, `numeric(18,2)`. */
export const CURRENCY_SCALE = 2;

/**
 * Validates and coerces every key of `values` against `meta`'s live columns, then (insert only) fills omitted
 * columns from their `defaultValue` and flags an omitted required column with no default. Returns every error
 * together (never stops at the first) so the caller can report them all in one `invalid_values`.
 */
export async function validateValues(tx: Transaction<DB>, meta: TableMeta, values: RowValuesInput, opts: ValidateOptions): Promise<ValidateResult> {
  const errors: Record<string, string> = {};
  const cells: ValidatedCells = {};

  for (const [key, raw] of Object.entries(values)) {
    const col = meta.columnsByKey.get(key);
    if (!col) {
      errors[key] = 'Unknown column';
      continue;
    }
    const r = await validateOneCell(tx, meta, col, raw, opts);
    if (!r.ok) {
      errors[key] = r.message;
      continue;
    }
    cells[col.physicalName] = r.value;
  }

  if (opts.mode === 'insert') {
    for (const col of meta.columnsByKey.values()) {
      if (col.isSystem || Object.hasOwn(values, col.key)) continue;
      if (col.defaultValue !== null && col.defaultValue !== undefined) {
        cells[col.physicalName] = col.defaultValue;
      } else if (col.required && col.type !== 'code_sequence') {
        // (a code_sequence column is filled by its database default, whatever its flag says)
        errors[col.key] = 'Required';
      }
    }
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, cells };
}

async function validateOneCell(
  tx: Transaction<DB>,
  meta: TableMeta,
  col: PhysicalColumnDTO,
  raw: unknown,
  opts: ValidateOptions,
): Promise<CellResult> {
  // Engine columns (descriptor kind 'engine': status): validateCell always refuses them ("Written only by the
  // workflow"); only the engine's own writes (origin 'workflow' with opts.runId set) may set one, and this is the one
  // kind it validates itself (Task 12/13/Engine own the full state-machine semantics; here it is just a non-empty
  // string, trimmed like single_select).
  if (isEngineType(col.type)) {
    // (CE-M2) the one other writer of a status column: a migration adopting a run (RowWriter has checked the run is that batch's adoption)
    if ((opts.origin !== 'workflow' && opts.origin !== 'migration') || !opts.runId) return { ok: false, message: 'Written only by the workflow' };
    if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, message: 'Expected status' };
    return { ok: true, value: raw.trim() };
  }

  // MIG1-T6: a code_sequence value is generated by the database on insert and is read-only after; only an import supplies one
  if (col.type === 'code_sequence') {
    if (opts.origin !== 'migration') return { ok: false, message: 'Read-only column' };
    if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return { ok: false, message: 'Expected a code like AAAA0001' };
  }

  const r = validateCell(col, raw);
  if (!r.ok || r.value === null) return r;

  if (col.type === 'currency' && typeof r.value === 'number' && Math.abs(r.value) >= CURRENCY_MAX_ABS) {
    return { ok: false, message: 'Number is too large' };
  }
  if (col.type === 'member') {
    const memberKey = `${meta.table.workspaceId}:${String(r.value).toLowerCase()}`;
    if (!opts.memo?.memberOk.has(memberKey)) {
      const active = await isActiveMember(tx, meta.table.workspaceId, r.value as string);
      if (!active) return { ok: false, message: 'Not a member of this workspace' };
      opts.memo?.memberOk.add(memberKey);
    }
  }
  if (col.type === 'link' && col.linkTableId) {
    if (!opts.catalog) throw new Error('validateValues: a link column needs opts.catalog');
    const linkKey = `${col.linkTableId}:${String(r.value).toLowerCase()}`;
    if (!opts.memo?.linkOk.has(linkKey)) {
      const target = await opts.catalog.load(tx, col.linkTableId, { workspaceId: meta.table.workspaceId });
      const visible = opts.linkAccess
        ? await linkRowVisible(tx, opts.linkAccess.ctx, opts.linkAccess.rowAccess, target, r.value as string)
        : await linkRowExists(tx, target, r.value as string);
      if (!visible) return { ok: false, message: 'Row not found' };
      opts.memo?.linkOk.add(linkKey);
    }
  }
  if (col.type === 'file') {
    return validateFileRefs(tx, meta, col, r.value as FileRef[], opts);
  }
  if (col.type === 'photo_checklist') {
    return validatePhotoRefs(tx, meta, col, r.value as PhotoChecklistValue, opts);
  }
  return r;
}

/**
 * Task 15: every `FileRef.path` must sit under this write's own row folder (`<ws>/<table>/<rowId>/`, no `..`), and
 * (for a path not already in the cell's current value) resolve through `StorageService.objectInfo` — its stored
 * `size`/`mime` replace whatever the caller sent, so a client cannot lie about either. No `opts.file` (unit tests
 * only; `RowWriter` always supplies it) skips the I/O and trusts the structurally-valid refs as-is.
 */
async function validateFileRefs(tx: Transaction<DB>, meta: TableMeta, col: PhysicalColumnDTO, refs: FileRef[], opts: ValidateOptions): Promise<CellResult> {
  if (!opts.file) return { ok: true, value: refs };
  const existing = new Map<string, FileRef>();
  const currentValue = opts.file.currentRec?.[col.physicalName];
  if (Array.isArray(currentValue)) {
    for (const f of currentValue) {
      if (f && typeof f === 'object' && typeof (f as FileRef).path === 'string') existing.set((f as FileRef).path, f as FileRef);
    }
  }
  const resolved = await resolveFileRefs(tx, meta, col, refs, existing, opts.file, opts.origin === 'migration');
  if (!resolved) return { ok: false, message: 'File not found' };
  return { ok: true, value: refs.map((r) => resolved.get(r.path)!) };
}

/**
 * CE-O3: a photo checklist cell holds many photos under its shots; each goes through the same checks as a file cell
 * (own row folder, issued by upload-url for THIS column and row, not an attachment, stored size and mime from
 * storage). A path already in the cell's current value is kept as stored. A path used twice in one cell is refused,
 * and a stored object that is not a photo type is refused.
 */
async function validatePhotoRefs(tx: Transaction<DB>, meta: TableMeta, col: PhysicalColumnDTO, value: PhotoChecklistValue, opts: ValidateOptions): Promise<CellResult> {
  if (!opts.file) return { ok: true, value };
  const photos = Object.values(value.shots).flatMap((s) => s.photos);
  if (new Set(photos.map((p) => p.path)).size !== photos.length) return { ok: false, message: 'A photo can be used only once' };
  const existing = new Map<string, FileRef>();
  const current = opts.file.currentRec?.[col.physicalName] as { shots?: Record<string, { photos?: FileRef[] }> } | null | undefined;
  for (const sh of Object.values(current?.shots ?? {})) {
    for (const f of sh?.photos ?? []) if (f && typeof f.path === 'string') existing.set(f.path, f);
  }
  const resolved = await resolveFileRefs(tx, meta, col, photos, existing, opts.file, opts.origin === 'migration');
  if (!resolved) return { ok: false, message: 'Photo not found' };
  const shots: PhotoChecklistValue['shots'] = {};
  for (const [id, sh] of Object.entries(value.shots)) {
    const kept: PhotoRef[] = [];
    for (const p of sh.photos) {
      const f = resolved.get(p.path)!;
      if (!isPhotoMime(f.mime, f.name)) return { ok: false, message: 'Photo not found' };
      kept.push(p.remark ? { path: f.path, name: f.name, size: f.size, mime: f.mime, remark: p.remark } : { path: f.path, name: f.name, size: f.size, mime: f.mime });
    }
    const entry: PhotoChecklistValue['shots'][string] = sh.na === true ? { photos: [], na: true } : { photos: kept };
    if (sh.remark) entry.remark = sh.remark;
    shots[id] = entry;
  }
  return { ok: true, value: value.groups ? { shots, groups: value.groups } : { shots } };
}

/** The shared path checks: the resolved ref per path, or `null` when any path is refused (one message for all, so no probing). */
async function resolveFileRefs(
  tx: Transaction<DB>,
  meta: TableMeta,
  col: PhysicalColumnDTO,
  refs: readonly FileRef[],
  existing: Map<string, FileRef>,
  file: NonNullable<ValidateOptions['file']>,
  migration: boolean,
): Promise<Map<string, FileRef> | null> {
  const { rowId, storage } = file;
  const prefix = `${meta.table.workspaceId.toLowerCase()}/${meta.table.id.toLowerCase()}/${rowId.toLowerCase()}/`;

  // (P Task 5, M2) A path that is a row attachment (live or soft-deleted) is never a file cell's: serialize against a
  // concurrent attachment register of the same path, then look the path up in `row_attachments`.
  await lockObjectPath(tx, meta.table.workspaceId, refs.filter((r) => !existing.has(r.path) && !r.path.includes('..') && r.path.startsWith(prefix)).map((r) => r.path));

  const out = new Map<string, FileRef>();
  for (const ref of refs) {
    if (ref.path.includes('..') || !ref.path.startsWith(prefix)) return null;
    const already = existing.get(ref.path);
    if (already) {
      out.set(ref.path, { path: already.path, name: already.name, size: already.size, mime: already.mime });
      continue;
    }
    const attached = await sql`select 1 from public.row_attachments where workspace_id = ${meta.table.workspaceId}::uuid and path = ${ref.path} limit 1`.execute(tx);
    if (attached.rows.length > 0) return null;
    // the path must have been issued by upload-url for THIS column and row (not another column's or an unsaved other upload)
    // (CE-M5) A migration write attaches an object the importer already placed in the row's folder, so it has no issuance.
    // It is held to the limits upload-url enforces, because no one checked the object when it was placed.
    if (!migration) {
      const issued = await sql`select 1 from public.row_file_uploads where workspace_id = ${meta.table.workspaceId}::uuid and path = ${ref.path} and table_id = ${meta.table.id}::uuid and row_id = ${rowId}::uuid and column_id = ${col.id}::uuid limit 1`.execute(tx);
      if (issued.rows.length === 0) return null;
    }
    let info: Awaited<ReturnType<typeof storage.objectInfo>>;
    try {
      info = await storage.objectInfo('table-files', ref.path);
    } catch (e) {
      // a malformed path or an object without a Content-Type is "no usable file", not a failure of the whole call
      if (e instanceof Error && /malformed response|invalid object path/.test(e.message)) return null;
      throw e;
    }
    if (!info) return null;
    if (migration) {
      if (info.size > FILE_LIMITS.maxBytes || ref.name.length > FILE_LIMITS.maxName || !isMimeAllowed(info.mime, ref.name)) return null;
      // Record the path like upload-url does: the attachment register refuses a path with an upload record, so the object stays a
      // file cell's object after the cell stops holding it (under the path lock taken above).
      await sql`insert into public.row_file_uploads (workspace_id, table_id, row_id, column_id, path)
        values (${meta.table.workspaceId}::uuid, ${meta.table.id}::uuid, ${rowId}::uuid, ${col.id}::uuid, ${ref.path})
        on conflict do nothing`.execute(tx);
    }
    out.set(ref.path, { path: ref.path, name: ref.name, size: info.size, mime: info.mime });
  }
  return out;
}

/**
 * (P Task 5, M2) Transaction-scoped advisory lock per storage path (sorted, so two writers never deadlock). Held by the
 * file-cell check above and by the attachment register, which each check the other side's table before writing theirs.
 */
export async function lockObjectPath(tx: Transaction<DB>, workspaceId: string, paths: string[]): Promise<void> {
  for (const path of [...new Set(paths)].sort()) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`${workspaceId}/${path}`}, 0))`.execute(tx);
  }
}

async function isActiveMember(tx: Transaction<DB>, workspaceId: string, userId: string): Promise<boolean> {
  const r = await sql<{ ok: boolean }>`
    select exists(
      select 1 from public.workspace_members
      where workspace_id = ${workspaceId}::uuid and user_id = ${userId}::uuid and status = 'active'
    ) ok`.execute(tx);
  return r.rows[0]?.ok === true;
}

/** Existence only — used when no `linkAccess` was given (the unit tests; `RowWriter` always passes one). */
async function linkRowExists(tx: Transaction<DB>, target: TableMeta, rowId: string): Promise<boolean> {
  const { rel, guard } = tableRef(target);
  // the guard sits in the outer select's WHERE (not inside the exists subquery)
  const r = await sql<{ ok: boolean }>`select exists(select 1 from ${rel} where id = ${rowId}::uuid) ok where ${guard}`.execute(tx);
  return r.rows[0]?.ok === true;
}

/**
 * (Task 12) The target row must exist AND satisfy the TARGET table's `rowPredicate.view` for the writer's actor — a
 * row that exists but is outside view scope is indistinguishable from a missing one ("Row not found"), never a
 * separate error, so a link column cannot be used to probe for the existence of rows the actor cannot see. No
 * `view` action at all on the target table → nothing is visible there, full stop.
 */
async function linkRowVisible(
  tx: Transaction<DB>,
  ctx: TenantContext,
  rowAccess: RowAccessPort,
  target: TableMeta,
  rowId: string,
): Promise<boolean> {
  const access = await rowAccess.effectiveAccess({ ...ctx, workspaceId: target.table.workspaceId }, target.table.id);
  if (!access.actions.includes('view')) return false;
  const pred = access.rowPredicate.view ?? null;
  const { rel, guard } = tableRef(target);
  if (!pred) {
    const r = await sql<{ ok: boolean }>`select exists(select 1 from ${rel} where id = ${rowId}::uuid) ok where ${guard}`.execute(tx);
    return r.rows[0]?.ok === true;
  }
  const cond = predicateSql(pred);
  const r = await sql<{ ok: boolean }>`select exists(select 1 from ${rel} as r where r.id = ${rowId}::uuid and (${cond})) ok where ${guard}`.execute(tx);
  return r.rows[0]?.ok === true;
}
