import { Injectable } from '@nestjs/common';
import type { CommitEffect, CreateBindingRequest, NamedCheck, Problem, SelectOption, TableWorkflowDTO, UpdateBindingRequest, UpdateWorkflowVersionRequest, WorkflowVersionDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { notFound, PlatformError } from '../../common/errors';
import { runPostCommit, type PostCommit } from '../../common/post-commit';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { ledgerPostFacts } from '../ledger/ledger-post-validate';
import { AuditService } from '../workspace/audit.service';
import { FunctionsService } from '../functions/functions.service';
import { DdlExecutor } from '../tables/ddl/ddl-executor';
import { assertPermission } from '../tables/permission';
import { TableCatalog } from '../tables/table-catalog';
import { TablesService } from '../tables/tables.service';
import { invalidDefinition } from './graph-check';
import { jsonDepth, MAX_SCHEMA_DEPTH } from './workflow-export';
import { GraphRepo, statusOptions, toVersionDTO } from './graph.repo';
import { startCheckProblems } from './pipeline/start-checks';
import { sameReadTables, START_READ_AS_KEY, startCheckReadKeys, tableIdsOfKeys } from './start-check-reads';
import { ValidateService } from './validate.service';
import { WorkflowsService } from './workflows.service';

type Tx = Transaction<DB>;

/** What a binding of an existing workflow takes: `create` without the workflow's key and name. */
export type AttachBindingRequest = Omit<CreateBindingRequest, 'workflowKey' | 'workflowName'>;

const json = (v: unknown): string => JSON.stringify(v);

const norm = (c: SelectOption): string => JSON.stringify([c.value, c.label, c.color ?? null]);
const sameChoices = (a: SelectOption[], b: SelectOption[]): boolean => a.length === b.length && a.every((c, i) => norm(c) === norm(b[i]));

/**
 * Table bindings (02 §3, Track D Task 5): `POST /v1/tables/:id/workflows` creates the workflow, its draft v1, the status
 * column (through A's `addStatusColumn`, which needs a `withDdl` transaction for the table) and the `table_workflows`
 * row in one transaction. The status column has no options until the first publish (`syncOptions`); `PATCH
 * /v1/table-workflows/:id` re-runs the sync from the published version, which repairs a sync that failed after a publish
 * (`status_options_drift`).
 */
@Injectable()
export class BindingsService {
  constructor(
    private readonly db: DbService,
    private readonly ddl: DdlExecutor,
    private readonly tables: TablesService,
    private readonly catalog: TableCatalog,
    private readonly graph: GraphRepo,
    private readonly workflows: WorkflowsService,
    private readonly functions: FunctionsService,
    private readonly validation: ValidateService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Start checks read their Functions' own bound tables as the workflow, so (like `read_as: workflow` at publish) the author
   * must `manage` every one of them (`403 missing_permission {permission: 'manage', tableId}`). Returns the table ids, for the audit.
   */
  async #requireStartReadsManage(ctx: TenantContext, checks: NamedCheck[]): Promise<string[]> {
    const keys = startCheckReadKeys(checks);
    if (keys.length === 0) return [];
    const ids = await this.db.withTenant(ctx, (tx) => tableIdsOfKeys(tx, ctx.workspaceId, keys));
    for (const tableId of ids) {
      if (!(await this.access.effectiveAccess(ctx, tableId)).canManage) {
        throw new PlatformError('missing_permission', 'Reading as the workflow needs manage access to every table the start checks read', { permission: 'manage', tableId });
      }
    }
    return ids;
  }

  /** The tables read now must be those `manage` was checked on (else the tables changed in between: `409 conflict`, retry-safe: nothing was written). */
  #sameReads(now: string[], checked: string[] | undefined): void {
    if (checked === undefined) return;
    if (!sameReadTables(now, checked)) {
      throw new PlatformError('conflict', 'The start checks changed while the binding was being saved; try again');
    }
  }

  async #auditStartReads(tx: Tx, ctx: TenantContext, workflowId: string, bindingId: string, tableIds: string[]): Promise<void> {
    if (tableIds.length === 0) return;
    await this.audit.write(tx, ctx, { action: 'workflow.read_as', targetType: 'table_workflow', targetId: bindingId, data: { workflowId, transitionKey: START_READ_AS_KEY, tableIds } });
  }

  /**
   * A binding's start effects are live as soon as they are saved (no publish), so a `ledger_post` among them needs the
   * `ledger_post` permission (checked by the caller of `createInTx` / `updateInTx`), and is audited here as `workflow.ledger_post`.
   */
  async #auditLedgerPost(tx: Tx, ctx: TenantContext, effects: readonly CommitEffect[] | undefined, workflowId: string, bindingId: string): Promise<void> {
    const facts = ledgerPostFacts(effects);
    if (facts.length === 0) return;
    await this.audit.write(tx, ctx, { action: 'workflow.ledger_post', targetType: 'table_workflow', targetId: bindingId, data: { workflowId, effects: facts.map((f) => ({ transitionKey: null, ...f })) } });
  }

  /** `manage_tables` and `design_workflows`; 409 `duplicate_key` for a taken workflow key or column key. */
  async create(ctx: TenantContext, tableId: string, req: CreateBindingRequest): Promise<TableWorkflowDTO> {
    const ws = ctx.workspaceId;
    // rights first: nothing is locked (or looked up) for a caller who may not bind
    await this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      await assertPermission(tx, ws, 'design_workflows');
      if (ledgerPostFacts(req.startEffects).length > 0) await assertPermission(tx, ws, 'ledger_post');
    });
    const checked = await this.#requireStartReadsManage(ctx, (req.startChecks ?? []) as NamedCheck[]);
    const { binding, post } = await this.db.withDdl(ctx, tableId.toLowerCase(), async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      await assertPermission(tx, ws, 'design_workflows');
      if (ledgerPostFacts(req.startEffects).length > 0) await assertPermission(tx, ws, 'ledger_post');
      return this.#createInTx(tx, ctx, tableId, req, checked);
    });
    await runPostCommit(post);
    return binding;
  }

  /**
   * `create` inside the caller's `withDdl` transaction for the table: no permission check (the caller has `manage_tables`,
   * `design_workflows`, `ledger_post` for a ledger effect, and `manage` on every table the start checks read, which this helper does not re-check); `post` is for the caller to run after its commit.
   */
  createInTx(tx: Tx, ctx: TenantContext, tableId: string, req: CreateBindingRequest): Promise<{ binding: TableWorkflowDTO; post: PostCommit[] }> {
    return this.#createInTx(tx, ctx, tableId, req);
  }

  /** `checked` (the public `create` only): the table ids `manage` was checked on before the transaction; the tables read now must be the same (else `409 conflict`, nothing was written). */
  async #createInTx(tx: Tx, ctx: TenantContext, tableId: string, req: CreateBindingRequest, checked?: string[]): Promise<{ binding: TableWorkflowDTO; post: PostCommit[] }> {
    await this.tables.lockTableInTx(tx, tableId);
    // the tables the start checks read, for the audit (the caller checked `manage` on them)
    const readIds = await this.ddl.withRole(tx, 'wb_app', () => tableIdsOfKeys(tx, ctx.workspaceId, startCheckReadKeys((req.startChecks ?? []) as NamedCheck[])));
    this.#sameReads(readIds, checked);
    const startChecks = await this.#checkStartChecks(tx, ctx, req.startChecks ?? []);
    const workflowId = await this.ddl.withRole(tx, 'wb_app', () => this.workflows.createInTx(tx, ctx, { key: req.workflowKey, name: req.workflowName }));
    return this.#bindInTx(tx, ctx, workflowId, tableId, req, startChecks, readIds);
  }

  /**
   * Binds an EXISTING workflow of the workspace to a table inside the caller's `withDdl` transaction for that table (config apply: the workflow's draft is
   * made from its files, the binding follows): adds the status column through the binding (no options until the first publish) and the `table_workflows` row.
   * No permission check (the caller has `manage_tables`, `design_workflows`, `ledger_post` for a ledger effect, and, for the tables the start checks read as the
   * workflow, `manage` on them: the apply checks that on the draft it publishes, `PublishService.assertReadAsManageInTx`). Everything else of `create` is kept:
   * the table lock, the start checks validated and pinned, the start definition validated, the duplicate column key, the audits. The workflow and the table
   * must be of `ctx`'s workspace (else `404`), and the workflow must not be bound already (`409 conflict`, reason `already_bound`). `post` is for the caller to run after its commit.
   */
  async attachInTx(tx: Tx, ctx: TenantContext, workflowId: string, tableId: string, req: AttachBindingRequest): Promise<{ binding: TableWorkflowDTO; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    const ws = ctx.workspaceId;
    await this.tables.lockTableInTx(tx, tableId);
    const found = await this.ddl.withRole(tx, 'wb_app', async () => ({
      workflow: (await sql<{ id: string }>`select id from public.workflows where workspace_id = ${ws}::uuid and id = ${workflowId}::uuid and archived_at is null for no key update`.execute(tx)).rows[0],
      bound: (await sql<{ id: string }>`select id from public.table_workflows where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid`.execute(tx)).rows[0],
    }));
    if (!found.workflow) throw notFound();
    if (found.bound) throw new PlatformError('conflict', 'The workflow is bound to a table already', { reason: 'already_bound' });
    const readIds = await this.ddl.withRole(tx, 'wb_app', () => tableIdsOfKeys(tx, ws, startCheckReadKeys((req.startChecks ?? []) as NamedCheck[])));
    const startChecks = await this.#checkStartChecks(tx, ctx, req.startChecks ?? []);
    return this.#bindInTx(tx, ctx, workflowId, tableId, req, startChecks, readIds);
  }

  /** The status column and the `table_workflows` row of a workflow, then the checks of the start definition and the audits (the table is locked, the start checks validated). */
  async #bindInTx(tx: Tx, ctx: TenantContext, workflowId: string, tableId: string, req: AttachBindingRequest, startChecks: NamedCheck[], readIds: string[]): Promise<{ binding: TableWorkflowDTO; post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    const column = await this.tables.addStatusColumn(tx, ctx, tableId, req.statusColumn, workflowId);
    return this.ddl.withRole(tx, 'wb_app', async () => {
      await sql`
        insert into public.table_workflows (workspace_id, table_id, workflow_id, status_column_id, start_policy, start_condition, start_checks, start_effects, restart_policy)
        values (${ws}::uuid, ${column.tableId}::uuid, ${workflowId}::uuid, ${column.id}::uuid, ${req.startPolicy},
                ${req.startCondition == null ? null : json(req.startCondition)}::jsonb, ${json(startChecks)}::jsonb, ${json(req.startEffects ?? [])}::jsonb, ${req.restartPolicy})`.execute(tx);
      if ((req.startEffects ?? []).length > 0 || startChecks.length > 0) await this.#checkStartDefinition(tx, ctx, workflowId);
      const created = (await this.graph.binding(tx, ws, workflowId)) as TableWorkflowDTO;
      await this.#auditStartReads(tx, ctx, workflowId, created.id, readIds);
      await this.#auditLedgerPost(tx, ctx, req.startEffects, workflowId, created.id);
      return { binding: created, post: [] };
    });
  }

  /** `manage_tables`. Updates the policies and re-runs the status column sync from the published version (idempotent). */
  async update(ctx: TenantContext, bindingId: string, req: UpdateBindingRequest): Promise<TableWorkflowDTO> {
    const ws = ctx.workspaceId;
    await this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      if (ledgerPostFacts(req.startEffects).length > 0) await assertPermission(tx, ws, 'ledger_post');
    });
    const row = await this.db.withTenant(ctx, async (tx) =>
      (
        await sql<{ tableId: string }>`
          select table_id as "tableId" from public.table_workflows where workspace_id = ${ws}::uuid and id = ${bindingId}::uuid`.execute(tx)
      ).rows[0],
    );
    if (!row) throw notFound();
    const checked = req.startChecks ? await this.#requireStartReadsManage(ctx, req.startChecks as NamedCheck[]) : undefined;
    const { binding, post } = await this.db.withDdl(ctx, row.tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      if (ledgerPostFacts(req.startEffects).length > 0) await assertPermission(tx, ws, 'ledger_post');
      return this.#updateInTx(tx, ctx, bindingId, req, checked);
    });
    await runPostCommit(post);
    return binding;
  }

  /**
   * `update` inside the caller's `withDdl` transaction for the binding's table: no permission check (the caller has `manage_tables`,
   * `ledger_post` for a ledger effect, and `manage` on every table the start checks read, which this helper does not re-check); `post` is for the caller to run after its commit.
   */
  updateInTx(tx: Tx, ctx: TenantContext, bindingId: string, req: UpdateBindingRequest): Promise<{ binding: TableWorkflowDTO; post: PostCommit[] }> {
    return this.#updateInTx(tx, ctx, bindingId, req);
  }

  /** `checked`: as for `#createInTx`. */
  async #updateInTx(tx: Tx, ctx: TenantContext, bindingId: string, req: UpdateBindingRequest, checked?: string[]): Promise<{ binding: TableWorkflowDTO; post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    // the binding's table is locked before anything is read or changed (the public `update` already holds it: re-entrant)
    const owner = await this.ddl.withRole(tx, 'wb_app', async () =>
      (await sql<{ tableId: string }>`select table_id as "tableId" from public.table_workflows where workspace_id = ${ws}::uuid and id = ${bindingId}::uuid`.execute(tx)).rows[0],
    );
    if (!owner) throw notFound();
    await this.tables.lockTableInTx(tx, owner.tableId);
    const readIds = req.startChecks ? await this.ddl.withRole(tx, 'wb_app', () => tableIdsOfKeys(tx, ws, startCheckReadKeys(req.startChecks as NamedCheck[]))) : [];
    this.#sameReads(readIds, checked);
    const startChecks = req.startChecks ? await this.#checkStartChecks(tx, ctx, req.startChecks) : undefined;
    const b = await this.ddl.withRole(tx, 'wb_app', async () => {
      const cur = (
        await sql<{ workflowId: string; statusColumnId: string }>`
          select workflow_id as "workflowId", status_column_id as "statusColumnId" from public.table_workflows
          where workspace_id = ${ws}::uuid and id = ${bindingId}::uuid for update`.execute(tx)
      ).rows[0];
      if (!cur) throw notFound();
      const sets = [
        req.startPolicy !== undefined ? sql`start_policy = ${req.startPolicy}` : null,
        req.startCondition !== undefined ? sql`start_condition = ${req.startCondition === null ? null : json(req.startCondition)}::jsonb` : null,
        req.restartPolicy !== undefined ? sql`restart_policy = ${req.restartPolicy}` : null,
        startChecks !== undefined ? sql`start_checks = ${json(startChecks)}::jsonb` : null,
        req.startEffects !== undefined ? sql`start_effects = ${json(req.startEffects)}::jsonb` : null,
      ].filter((x) => x !== null);
      if (sets.length > 0) {
        await sql`update public.table_workflows set ${sql.join(sets, sql`, `)} where workspace_id = ${ws}::uuid and id = ${bindingId}::uuid`.execute(tx);
      }
      // (Review S8) only a changed start definition is re-validated: changing the condition or a policy must not be blocked by an old defect of it
      if (req.startChecks !== undefined || req.startEffects !== undefined) await this.#checkStartDefinition(tx, ctx, cur.workflowId);
      await this.#auditStartReads(tx, ctx, cur.workflowId, bindingId, readIds);
      await this.#auditLedgerPost(tx, ctx, req.startEffects, cur.workflowId, bindingId);
      return cur;
    });
    await this.#syncInTx(tx, ctx, b.statusColumnId, b.workflowId);
    return { binding: await this.ddl.withRole(tx, 'wb_app', async () => (await this.graph.binding(tx, ws, b.workflowId)) as TableWorkflowDTO), post: [] };
  }

  /**
   * `PATCH /v1/workflow-versions/:id` (Rev 5, 5a): a standalone workflow's `startChecks` / `startEffects`, DRAFT only
   * (`409 workflow_locked`). Design permission on the workflow (`design_workflows` or `can_design`), like every graph edit.
   * Validated as `/validate` would (`check_shape`, `unknown_logic_op`, `start_check_calls`, `checkRef` of function checks, the
   * `effect_*` codes, `start_checks_bound` for a workflow bound to a table: its start checks live on the binding) →
   * `422 invalid_definition {problems}`; function refs are pinned when the version is published.
   */
  updateVersion(ctx: TenantContext, versionId: string, req: UpdateWorkflowVersionRequest): Promise<WorkflowVersionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const v = await this.graph.version(tx, ws, versionId, 'update');
      await this.workflows.requireDesign(tx, ctx, v.workflow_id);
      if (v.status !== 'draft') throw new PlatformError('workflow_locked', 'Only a draft version can be edited');
      const problems: Problem[] = [];
      if (req.startChecks) {
        problems.push(...startCheckProblems(req.startChecks, 'startChecks'));
        for (const c of req.startChecks) {
          if (c.function) problems.push(...(await this.functions.checkRef(tx, c.function, { context: 'check', where: `startChecks.${c.key}`, bindingsSource: {}, workspaceId: ctx.workspaceId })));
        }
      }
      if (req.runVariablesSchema && jsonDepth(req.runVariablesSchema) > MAX_SCHEMA_DEPTH) {
        problems.push({ level: 'error', code: 'invalid_schema', message: `runVariablesSchema: nested deeper than ${MAX_SCHEMA_DEPTH} levels`, path: 'runVariablesSchema' });
      }
      for (const reserved of ['run', 'context']) {
        if (Object.prototype.hasOwnProperty.call(req.runVariablesSchema?.properties ?? {}, reserved)) {
          problems.push({ level: 'error', code: 'invalid_schema', message: `runVariablesSchema: '${reserved}' is reserved (it is a path prefix); pick another name`, path: `runVariablesSchema.properties.${reserved}` });
        }
      }
      const errors = problems.filter((p) => p.level === 'error');
      if (errors.length > 0) throw invalidDefinition(errors);
      const set = {
        // the column is NOT NULL with `{}` for "none declared"
        ...(req.runVariablesSchema !== undefined ? { run_variables_schema: json(req.runVariablesSchema ?? {}) } : {}),
        ...(req.startChecks !== undefined ? { start_checks: json(req.startChecks) } : {}),
        ...(req.startEffects !== undefined ? { start_effects: json(req.startEffects) } : {}),
      };
      const row =
        Object.keys(set).length === 0
          ? v
          : await tx.updateTable('workflow_versions').set(set).where('workspace_id', '=', ws).where('id', '=', versionId).returningAll().executeTakeFirstOrThrow();
      const after = await this.validation.startProblems(tx, ctx, versionId);
      if (after.length > 0) throw invalidDefinition(after);
      if (req.runVariablesSchema !== undefined) {
        await this.audit.write(tx, ctx, { action: 'workflow.run_variables_updated', targetType: 'workflow_version', targetId: versionId, data: { workflowId: v.workflow_id, version: v.version, cleared: req.runVariablesSchema === null } });
      }
      return toVersionDTO(row);
    });
  }

  /**
   * The status column sync of a publish, in its own `withDdl` transaction after the publish committed. The caller has
   * checked publish rights. The options are read here, from the workflow's CURRENT published version and inside the
   * table's DDL transaction, never passed in: a sync that runs late (after a newer publish) writes the newer options,
   * so syncs arriving out of order cannot leave stale ones. Running it again is a no-op.
   */
  syncOptions(ctx: TenantContext, tableId: string, columnId: string, workflowId: string): Promise<void> {
    return this.db.withDdl(ctx, tableId, (tx) => this.#syncInTx(tx, ctx, columnId, workflowId));
  }

  /**
   * `syncOptions` inside the caller's own `withDdl` transaction (a config apply, which publishes and records what it applied in one transaction): the same read of the
   * current published version, the same no-op when the options already match. The caller has checked publish rights.
   */
  syncOptionsInTx(tx: Tx, ctx: TenantContext, columnId: string, workflowId: string): Promise<void> {
    return this.#syncInTx(tx, ctx, columnId, workflowId);
  }

  /** Replaces the column's options and check constraint (`not valid`) with the published version's states; skips DDL and audit when they already match. */
  async #syncInTx(tx: Tx, ctx: TenantContext, columnId: string, workflowId: string): Promise<void> {
    const options = await this.ddl.withRole(tx, 'wb_app', () => this.#publishedOptions(tx, ctx.workspaceId, workflowId));
    if (!options) return;
    const { column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ctx.workspaceId });
    const current = (column.options as { choices?: SelectOption[] } | null)?.choices;
    if (current && sameChoices(current, options)) return;
    await this.tables.syncStatusOptions(tx, ctx, columnId, options);
  }

  /** The options for the published version of a workflow; `null` when it has none. */
  async #publishedOptions(tx: Tx, ws: string, workflowId: string): Promise<SelectOption[] | null> {
    const wf = await tx.selectFrom('workflows').select('published_version_id').where('workspace_id', '=', ws).where('id', '=', workflowId).executeTakeFirst();
    if (!wf?.published_version_id) return null;
    const states = await tx
      .selectFrom('states')
      .select(['key', 'name', 'kind', 'color'])
      .where('workspace_id', '=', ws)
      .where('version_id', '=', wf.published_version_id)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return statusOptions(states);
  }

  /**
   * The start checks of a binding, validated and pinned at save: `check_shape`, `unknown_logic_op`, `start_check_calls`
   * (`startCheckProblems`), `FunctionsService.checkRef` for each function check, then every `FunctionRef` pinned to its
   * function's current published version (a binding is not versioned, so it is pinned here and not at publish).
   * `422 invalid_definition {problems}`. Returns the pinned checks.
   */
  async #checkStartChecks(tx: Tx, ctx: TenantContext, checks: NamedCheck[]): Promise<NamedCheck[]> {
    const problems: Problem[] = startCheckProblems(checks, 'startChecks');
    return this.ddl.withRole(tx, 'wb_app', async () => {
      for (const c of checks) {
        if (!c.function) continue;
        problems.push(...(await this.functions.checkRef(tx, c.function, { context: 'check', where: `startChecks.${c.key}`, bindingsSource: {}, workspaceId: ctx.workspaceId })));
      }
      const errors = problems.filter((p) => p.level === 'error');
      if (errors.length > 0) throw invalidDefinition(errors);
      const pinned: NamedCheck[] = [];
      for (const c of checks) pinned.push(c.function ? { ...c, function: await this.functions.pin(tx, c.function, ctx.workspaceId) } : c);
      return pinned;
    });
  }

  /**
   * After the binding row is written: the start checks and start effects of the workflow as `/validate` sees them (`effect_*`,
   * `start_check_calls`, ...), evaluated on its draft (else its published version). Throws inside the caller's transaction, so
   * nothing is saved.
   */
  async #checkStartDefinition(tx: Tx, ctx: TenantContext, workflowId: string): Promise<void> {
    await this.ddl.withRole(tx, 'wb_app', async () => {
      const versions = await tx.selectFrom('workflow_versions').select(['id', 'status']).where('workspace_id', '=', ctx.workspaceId).where('workflow_id', '=', workflowId).orderBy('version', 'desc').execute();
      const v = versions.find((x) => x.status === 'draft') ?? versions[0];
      if (!v) return;
      const problems = await this.validation.startProblems(tx, ctx, v.id);
      if (problems.length > 0) throw invalidDefinition(problems);
    });
  }
}
