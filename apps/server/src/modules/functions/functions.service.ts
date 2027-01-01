import { Injectable } from '@nestjs/common';
import type {
  CreateFunctionRequest,
  FunctionContext,
  FunctionDefinition,
  FunctionDetailDTO,
  FunctionRef,
  FunctionTestReport,
  FunctionVersion,
  PermissionKey,
  Problem,
  RunFunctionResult,
  SaveFunctionVersionRequest,
  TypeSchema,
  UpdateFunctionRequest,
} from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../common/errors';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { writeAuditEntry } from '../workspace/audit.service';
import type { DB, Functions, FunctionVersions } from '../../db/schema.generated';
import { BindingResolver } from './binding-resolver';
import { declarationsFor } from './declarations';
import { toFunctionDefinition, toFunctionVersion } from './dto';
import { invoke, type InvokeOptions } from './invoke';
import { FunctionPool } from './pool';
import { type BindingsSchemaOpts, checkFunctionRef, pinFunctionRef } from './pinning';
import { type PrecheckedFunctionReport, precheckFunctionVersion, publishFunctionVersion, publishPrecheckedFunctionVersion } from './publish';
import { runTests } from './tests-runner';
import { usedBy } from './used-by';

export { unwrapResult } from './invoke';

/**
 * Function keys. 01/02 define no function-specific pattern; this is the role/connector/operation key rule of 01 Global
 * Constraints (`^[a-z][a-z0-9_]{1,40}$`, also `FORM_KEY_RE`).
 */
export const FUNCTION_KEY_RE = /^[a-z][a-z0-9_]{1,40}$/;

/** A new function's first draft (Track L Task 5). */
const EMPTY_OBJECT_SCHEMA: TypeSchema = Object.freeze({ type: 'object', 'x-wb-type': 'object', properties: {} }) as TypeSchema;
const DEFAULT_FUNCTION_CODE = '(input, h) => ({})';

type FunctionRow = Selectable<Functions>;
type VersionRow = Selectable<FunctionVersions>;

/**
 * `private.has_permission` for the acting user in the request's workspace; `missing_permission` otherwise. Exported
 * (Track L Task 8) so `bindings.controller.ts`'s `POST /v1/workspaces/:ws/functions/run` — a draft version or any fixtures need
 * `manage_functions`, same as every other functions-write endpoint — can reuse it without duplicating the query.
 */
export async function requirePermission(tx: Transaction<DB>, ctx: TenantContext, permission: PermissionKey): Promise<void> {
  const r = await sql<{ ok: boolean }>`select private.has_permission(${ctx.workspaceId}::uuid, ${permission}) as ok`.execute(tx);
  if (!r.rows[0]?.ok) throw new PlatformError('missing_permission', `You need the ${permission} permission`, { permission });
}

function assertFunctionKey(key: string): void {
  if (!FUNCTION_KEY_RE.test(key)) {
    throw new PlatformError('invalid_key', 'Keys start with a lowercase letter and use a-z, 0-9 and _ (2–41 characters)', {
      pattern: FUNCTION_KEY_RE.source,
    });
  }
}

/** FunctionsModule definitions (02 §3): list, create, detail, draft, save. */
@Injectable()
export class FunctionsService {
  constructor(
    private readonly db: DbService,
    private readonly pool: FunctionPool,
    private readonly resolver: BindingResolver,
  ) {}

  /** Every function of the workspace (archived included), by key. */
  list(ctx: TenantContext): Promise<FunctionDefinition[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const rows = await tx.selectFrom('functions').selectAll().where('workspace_id', '=', ctx.workspaceId).orderBy('key').execute();
      return rows.map(toFunctionDefinition);
    });
  }

  /** `manage_functions`; `invalid_key` for a malformed key; a taken key → 409 `duplicate_key` (unique `(ws, key)`). */
  create(ctx: TenantContext, req: CreateFunctionRequest): Promise<FunctionDefinition> {
    assertFunctionKey(req.key);
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'manage_functions');
      return this.createInTx(tx, ctx, req);
    });
  }

  /**
   * Transaction-composable `create`: NO permission check (the public `create` checks `manage_functions`; a caller of this helper must
   * have checked it, or be a config apply, whose gate has checked). Same errors as `create`. No post-commit work.
   */
  async createInTx(tx: Transaction<DB>, ctx: TenantContext, req: CreateFunctionRequest): Promise<FunctionDefinition> {
    assertTxWorkspace(tx, ctx);
    assertFunctionKey(req.key);
    const row = await tx
      .insertInto('functions')
      .values({
        workspace_id: ctx.workspaceId,
        key: req.key,
        name: req.name,
        description: req.description ?? null,
        created_by: ctx.actor.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toFunctionDefinition(row);
  }

  /**
   * Transaction-composable archive (config apply): NO permission check (a caller of this helper checked `manage_functions`). Locks the function row first, then refuses (409 `conflict`) while a transition, emitter, form or sync still refers to
   * it. Archiving an archived function changes nothing. Published versions stay readable by the runs pinned to them. No post-commit work.
   */
  async archiveInTx(tx: Transaction<DB>, ctx: TenantContext, functionId: string): Promise<FunctionDefinition> {
    assertTxWorkspace(tx, ctx);
    let fn = await this.#function(tx, ctx, functionId, true);
    if (fn.archived_at === null) {
      const users = await usedBy(tx, functionId);
      if (users.length > 0) throw new PlatformError('conflict', 'This function is still used; remove it from its callers first', { reason: 'in_use', usageCount: users.length });
      fn = await tx
        .updateTable('functions')
        .set({ archived_at: sql<Date>`now()` })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', functionId)
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    return toFunctionDefinition(fn);
  }

  /**
   * `manage_functions`. Sets or clears the description of a function (published, archived or not: it is documentation, not behaviour). Locks the
   * function row first, and audits `function.update` with the key and the changed field names, never the text.
   */
  update(ctx: TenantContext, functionId: string, req: UpdateFunctionRequest): Promise<FunctionDefinition> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'manage_functions');
      const fn = await this.#function(tx, ctx, functionId, true);
      const row = await tx
        .updateTable('functions')
        .set({ description: req.description })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', functionId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAuditEntry(tx, ctx, { action: 'function.update', targetType: 'function', targetId: functionId, data: { key: fn.key, fields: ['description'] } });
      return toFunctionDefinition(row);
    });
  }

  /**
   * `manage_functions`. Deletes a function that was never published (an orphan draft) with its draft versions, and audits `function.delete`
   * (key, name, version count; never the code) in the same transaction. Locks the function row first, then refuses with 409 `conflict` and a
   * `reason`: `published` (a published or archived version exists: archive the function instead), `in_use` (still referenced by a caller),
   * `has_results` (a draft was run, and `function_results` is append-only).
   */
  remove(ctx: TenantContext, functionId: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'manage_functions');
      const fn = await this.#function(tx, ctx, functionId, true);
      const versions = await tx.selectFrom('function_versions').select(['id', 'status']).where('workspace_id', '=', ctx.workspaceId).where('function_id', '=', functionId).execute();
      if (fn.published_version_id !== null || versions.some((v) => v.status !== 'draft')) {
        throw new PlatformError('conflict', 'This function has a published version; archive it instead of deleting it', { reason: 'published' });
      }
      const users = await usedBy(tx, functionId);
      if (users.length > 0) throw new PlatformError('conflict', 'This function is still used; remove it from its callers first', { reason: 'in_use', usageCount: users.length });
      const results = await tx.selectFrom('function_results').select('id').where('workspace_id', '=', ctx.workspaceId).where('function_version_id', 'in', versions.map((v) => v.id)).limit(1).executeTakeFirst();
      if (results) throw new PlatformError('conflict', 'A draft of this function was run and its audit results are kept, so it cannot be deleted', { reason: 'has_results' });
      await tx.deleteFrom('functions').where('workspace_id', '=', ctx.workspaceId).where('id', '=', functionId).execute(); // its versions go with it (cascade)
      await writeAuditEntry(tx, ctx, { action: 'function.delete', targetType: 'function', targetId: functionId, data: { key: fn.key, name: fn.name, versions: versions.length } });
    });
  }

  /** The function, its versions (newest first), the draft's id and where it is used. */
  detail(ctx: TenantContext, functionId: string): Promise<FunctionDetailDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const fn = await this.#function(tx, ctx, functionId);
      const versions = await tx
        .selectFrom('function_versions')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .where('function_id', '=', functionId)
        .orderBy('version', 'desc')
        .execute();
      return {
        function: toFunctionDefinition(fn),
        versions: versions.map(toFunctionVersion),
        draftVersionId: versions.find((v) => v.status === 'draft')?.id ?? null,
        usedBy: await usedBy(tx, functionId),
      };
    });
  }

  /**
   * `manage_functions`. The existing draft, or a new one at `version = max + 1`: a copy of the published version's
   * schemas, code and tests, or (no published version) empty object schemas, `(input, h) => ({})` and no tests. The
   * function row is locked first, so concurrent calls return the same draft.
   */
  draft(ctx: TenantContext, functionId: string): Promise<FunctionVersion> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'manage_functions');
      return this.draftInTx(tx, ctx, functionId);
    });
  }

  /**
   * Transaction-composable `draft`: NO permission check (the public `draft` checks `manage_functions`). Locks the function row first, then
   * reads its versions. No post-commit work.
   */
  async draftInTx(tx: Transaction<DB>, ctx: TenantContext, functionId: string): Promise<FunctionVersion> {
    assertTxWorkspace(tx, ctx);
    const fn = await this.#function(tx, ctx, functionId, true);
    const versions = await tx
      .selectFrom('function_versions')
      .selectAll()
      .where('workspace_id', '=', ctx.workspaceId)
      .where('function_id', '=', functionId)
      .execute();
    const existing = versions.find((v) => v.status === 'draft');
    if (existing) return toFunctionVersion(existing);

    const published = fn.published_version_id ? versions.find((v) => v.id === fn.published_version_id) : undefined;
    const next = versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;
    const row = await tx
      .insertInto('function_versions')
      .values({
        workspace_id: ctx.workspaceId,
        function_id: functionId,
        version: next,
        status: 'draft',
        input_schema: JSON.stringify(published?.input_schema ?? EMPTY_OBJECT_SCHEMA),
        output_schema: JSON.stringify(published?.output_schema ?? EMPTY_OBJECT_SCHEMA),
        code: published?.code ?? DEFAULT_FUNCTION_CODE,
        tests: JSON.stringify(published?.tests ?? []),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toFunctionVersion(row);
  }

  /** `manage_functions`; only a draft can be saved (409 `not_draft`; the `lock_function_version` trigger backs this up). */
  save(ctx: TenantContext, versionId: string, req: SaveFunctionVersionRequest): Promise<FunctionVersion> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'manage_functions');
      return this.saveInTx(tx, ctx, versionId, req);
    });
  }

  /**
   * Transaction-composable `save`: NO permission check (the public `save` checks `manage_functions`). Locks the function row, then the version row, then
   * checks its status. Same errors as `save`. No post-commit work.
   */
  async saveInTx(tx: Transaction<DB>, ctx: TenantContext, versionId: string, req: SaveFunctionVersionRequest): Promise<FunctionVersion> {
    assertTxWorkspace(tx, ctx);
    // Lock order function → version (as `draftInTx` and the publish take it): the unlocked peek reads only the immutable `function_id`.
    const peek = await tx.selectFrom('function_versions').select('function_id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', versionId).executeTakeFirst();
    if (!peek) throw notFound();
    await this.#function(tx, ctx, peek.function_id, true);
    const current = await tx
      .selectFrom('function_versions')
      .select(['id', 'status'])
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', versionId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw notFound();
    if (current.status !== 'draft') throw new PlatformError('not_draft', 'Only a draft version can be edited');
    const row = await tx
      .updateTable('function_versions')
      .set({
        input_schema: JSON.stringify(req.inputSchema),
        output_schema: JSON.stringify(req.outputSchema),
        code: req.code,
        tests: JSON.stringify(req.tests),
      })
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', versionId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return toFunctionVersion(row);
  }

  /**
   * Runs the tests of a version's content in the sandbox, with no transaction and no row involved (never run this inside the transaction that
   * publishes: the sandbox can outlast its idle timeout), and returns the report bound to the content hash, for `publishPrecheckedInTx`.
   * The caller checks `manage_functions`.
   */
  precheckContent(req: SaveFunctionVersionRequest): Promise<PrecheckedFunctionReport> {
    return precheckFunctionVersion(
      { inputSchema: req.inputSchema, outputSchema: req.outputSchema, code: req.code, tests: req.tests },
      this.pool,
      new Date().toISOString(),
    );
  }

  /**
   * `manage_functions`. `precheckContent` for a stored version, read in a short transaction of its own that is over before the tests run.
   */
  async precheck(ctx: TenantContext, versionId: string): Promise<PrecheckedFunctionReport> {
    const version = await this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'manage_functions');
      const row = await tx
        .selectFrom('function_versions')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', versionId)
        .executeTakeFirst();
      if (!row) throw notFound();
      return toFunctionVersion(row);
    });
    return precheckFunctionVersion(version, this.pool, new Date().toISOString());
  }

  /**
   * Transaction-composable publish of a version whose tests ran BEFORE the transaction (`precheck`): NO permission check (the public
   * `publish` checks `manage_functions`). Same gates and writes as `publish`, except the sandbox is not run here: the report must carry the
   * content hash of the locked version (409 `conflict`, reason `report_mismatch`, when the version changed or the report is for another
   * one) and be ok (422 `tests_failed`). The report must come from `precheck` / `precheckContent`, never from client input (the hash proves it
   * matches the content, not that the sandbox made it). Its error messages name the boundary `function:precheck`, not the function. No post-commit work.
   */
  publishPrecheckedInTx(tx: Transaction<DB>, ctx: TenantContext, versionId: string, report: PrecheckedFunctionReport): Promise<FunctionVersion> {
    assertTxWorkspace(tx, ctx);
    return publishPrecheckedFunctionVersion(tx, ctx, versionId, report);
  }

  /** `manage_functions`; POST /v1/function-versions/:id/test (Task 6) → `FunctionTestReport` (fixtures stand in for bindings). */
  test(ctx: TenantContext, versionId: string): Promise<FunctionTestReport> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'manage_functions');
      const version = await tx
        .selectFrom('function_versions')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', versionId)
        .executeTakeFirst();
      if (!version) throw notFound();
      return runTests(toFunctionVersion(version), this.pool, new Date().toISOString());
    });
  }

  /** `manage_functions`; POST /v1/function-versions/:id/publish (Task 6) → `FunctionVersion`; see `publishFunctionVersion`. */
  publish(ctx: TenantContext, versionId: string): Promise<FunctionVersion> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'manage_functions');
      return publishFunctionVersion(tx, ctx, this.pool, versionId);
    });
  }

  /** `member`; GET /v1/function-versions/:id/types (Task 9) → `{declarations}` (`declarationsFor`). */
  types(ctx: TenantContext, versionId: string): Promise<{ declarations: string }> {
    return this.db.withTenant(ctx, async (tx) => {
      const version = await tx
        .selectFrom('function_versions')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', versionId)
        .executeTakeFirst();
      if (!version) throw notFound();
      return { declarations: declarationsFor(toFunctionVersion(version)) };
    });
  }

  /**
   * In-process (D's pipeline stages 3/4b/6, O's form functions, E's Inflow mapping transforms; Task 8; 02 §3 — there
   * is no separate `runPinned`): loads `ref.versionId` (the function's published version when `null`), resolves
   * `ref.bindings` as the acting user, runs the sandboxed function and (unless `opts.audit === false`) writes one
   * `function_results` row. Binding errors (`binding_limit`, `hidden_column`, `not_found`, …) propagate; a function
   * failure comes back as `{ok: false, error}`, never thrown.
   */
  invoke(ctx: TenantContext, ref: FunctionRef, opts: InvokeOptions): Promise<RunFunctionResult> {
    return invoke(this.db, this.pool, this.resolver, ctx, ref, opts);
  }

  /** In-process (D, O, E; Task 6): `ref` pinned to the function's current published version. */
  pin(tx: Transaction<DB>, ref: FunctionRef, workspaceId: string): Promise<FunctionRef> {
    return pinFunctionRef(tx, ref, workspaceId);
  }

  /** In-process (D, O, E; Task 6): design-time problems for a `FunctionRef` used at `use.where`. */
  checkRef(
    tx: Transaction<DB>,
    ref: FunctionRef,
    use: { context: FunctionContext; where: string; bindingsSource?: BindingsSchemaOpts; workspaceId: string },
  ): Promise<Problem[]> {
    return checkFunctionRef(tx, ref, use);
  }

  async #function(tx: Transaction<DB>, ctx: TenantContext, functionId: string, lock = false): Promise<FunctionRow> {
    let q = tx.selectFrom('functions').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', functionId);
    if (lock) q = q.forUpdate();
    const fn = await q.executeTakeFirst();
    if (!fn) throw notFound();
    return fn;
  }
}
