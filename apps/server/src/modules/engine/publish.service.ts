import { Injectable, Logger } from '@nestjs/common';
import type { FunctionRef, WorkflowVersionDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { lockWorkflowAdvisory } from '../../common/workflow-advisory-lock';
import { PlatformError } from '../../common/errors';
import { runPostCommit, type PostCommit } from '../../common/post-commit';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { FunctionsService } from '../functions/functions.service';
import { RuleUsages } from '../rules/usages';
import { withRole } from '../tables/ddl/ddl-executor';
import { ledgerPostFacts } from '../ledger/ledger-post-validate';
import { AuditService } from '../workspace/audit.service';
import { type GateResult, ActivationGates, gateError } from './activation-gates';
import { BindingsService } from './bindings.service';
import { assertBulkCapableForm } from './bulk-capable';
import { type GraphSnapshot, GraphRepo, toVersionDTO } from './graph.repo';
import { releaseDraftRenames } from '../config/rename-journal';
import { graphRuleRefs } from './rule-binding';
import { type PublishPins, ValidateService } from './validate.service';

type Tx = Transaction<DB>;

const json = (v: unknown): string => JSON.stringify(v);
/** A refused gate throws the error publish always threw for it. */
const gate = (r: GateResult): void => {
  if (!r.ok) throw gateError(r);
};
const locked = (): PlatformError => new PlatformError('workflow_locked', 'Only a draft version can be published');

/** Whether a run of the version is still open: it keeps executing on its own version, so that version keeps its rule usages. */
export async function hasOpenRuns(tx: Tx, ws: string, versionId: string): Promise<boolean> {
  const r = await tx.selectFrom('workflow_runs').select('id').where('workspace_id', '=', ws).where('version_id', '=', versionId).where('status', '=', 'running').limit(1).executeTakeFirst();
  return r !== undefined;
}

/** The open runs of a version (`running`, including those waiting for a person, a timer or a signal). */
export async function countOpenRuns(tx: Tx, ws: string, versionId: string): Promise<number> {
  const r = await tx.selectFrom('workflow_runs').select(sql<string>`count(*)`.as('n')).where('workspace_id', '=', ws).where('version_id', '=', versionId).where('status', '=', 'running').executeTakeFirstOrThrow();
  return Number(r.n);
}

/** What a publish (or an unpublish that activates a fallback) leaves for after its commit: the status column to sync (the options are read at sync time). */
export interface StatusSync {
  workflowId: string;
  tableId: string;
  columnId: string;
}

/**
 * Publishing (02 §3, Track D Task 5). One transaction, the version row locked `for update`: validate (every error-level
 * problem is `invalid_definition`), gate `read_as: workflow`, pin forms and functions, materialise the escalation timers,
 * archive the previous published version and set the new one. The status column of a bound workflow (DDL, its own
 * `withDdl` transaction) is synced right after that commit from the workflow's current published version; a failed
 * sync (retried once) is not a failed publish: it is logged at `error`, audited as `workflow.status_sync_failed` and
 * shows as the warning `status_options_drift`, and `PATCH /v1/table-workflows/:id` repairs it.
 */
@Injectable()
export class PublishService {
  readonly #logger = new Logger('PublishService');

  constructor(
    private readonly db: DbService,
    private readonly graph: GraphRepo,
    private readonly validation: ValidateService,
    private readonly functions: FunctionsService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly bindings: BindingsService,
    private readonly usages: RuleUsages,
    private readonly gates: ActivationGates,
  ) {}

  /** `publish_workflows` or `can_publish` on the workflow; the version must be a draft (else `workflow_locked`). */
  async publish(ctx: TenantContext, versionId: string): Promise<WorkflowVersionDTO> {
    // the right is read before the publish transaction opens (it reads in its own transaction)
    const pre = await this.db.withTenant(ctx, (tx) => this.graph.version(tx, ctx.workspaceId, versionId));
    if (!(await this.access.workflowRights(ctx, pre.workflow_id)).canPublish) {
      throw new PlatformError('missing_permission', 'You need the publish_workflows permission or publish access to this workflow', { permission: 'publish_workflows' });
    }

    // `read_as: workflow` needs manage on every table the transition reads. The access check opens its own transaction,
    // so it runs here, before the locked one; the locked one only re-checks that nothing new is read.
    const checked = await this.#checkReadAsAccess(ctx, versionId);

    const { version, post } = await this.db.withTenant(ctx, (tx) => this.#publishInTx(tx, ctx, versionId, undefined, { checkLedgerPost: true, checkedReadTables: checked }));
    await runPostCommit(post);
    return version;
  }

  /**
   * `publish` inside the caller's `withDdl` transaction: no permission check (the caller has `publish_workflows`, `ledger_post`
   * for a ledger effect, and `manage` on every table a `read_as: workflow` transition reads) and nothing runs after the commit:
   * `post` holds the status column sync, for the caller to run once its own transaction committed. `pins` (by form id and
   * function id) names the version to pin instead of the current published one.
   */
  publishInTx(tx: Tx, ctx: TenantContext, versionId: string, pins?: PublishPins, opts: { checkLedgerPost?: boolean } = {}): Promise<{ version: WorkflowVersionDTO; post: PostCommit[] }> {
    return this.#publishInTx(tx, ctx, versionId, pins, { checkLedgerPost: opts.checkLedgerPost === true });
  }

  /**
   * The `read_as: workflow` gate of `publish`, inside the caller's transaction (config apply): the acting person needs manage access to every table
   * a `read_as: workflow` transition of the draft reads (`missing_permission`, details `{permission, tableId}`). Read only; the actor of `ctx` decides.
   * `key`: an API key applies, who never decides what a workflow reads as itself (a human does), so ANY use of it (a transition, a
   * function binding, a start check) is refused (`forbidden`, reason `principal_cannot_grant`): what the published draft actually reads is authoritative.
   */
  async assertReadAsManageInTx(tx: Tx, ctx: TenantContext, versionId: string, opts: { key?: boolean } = {}): Promise<void> {
    await withRole(tx, 'wb_app', async () => {
      const uses = await this.gates.readAsUses(tx, ctx, await this.graph.load(tx, versionId, ctx.workspaceId));
      if (opts.key && uses.length > 0) throw new PlatformError('forbidden', 'An API key cannot apply a workflow that reads as the workflow', { reason: 'principal_cannot_grant' });
      const checked = new Set<string>();
      for (const u of uses) {
        for (const tableId of u.tableIds) {
          if (checked.has(tableId)) continue;
          if (!(await this.access.effectiveAccessIn(tx, ctx.actor, tableId)).canManage) {
            throw new PlatformError('missing_permission', 'Reading as the workflow needs manage access to every table the transition reads', { permission: 'manage', tableId });
          }
          checked.add(tableId);
        }
      }
    });
  }

  /** Whether publishing this version needs `ledger_post` (a ledger effect on a transition or on the start). Read only; as `wb_app`. */
  async needsLedgerPost(tx: Tx, ws: string, versionId: string): Promise<boolean> {
    const g = await this.graph.load(tx, versionId, ws);
    return (
      g.transitions.some((t) => ledgerPostFacts(t.commitEffects).length > 0) || ledgerPostFacts((g.binding ? g.binding.startEffects : g.version.startEffects) ?? []).length > 0
    );
  }

  /**
   * `checks` (the public `publish` only): `checkLedgerPost` turns on the `ledger_post` permission check; `checkedReadTables` are the
   * tables whose `manage` was checked before the transaction (the tables read now must be among them).
   */
  async #publishInTx(
    tx: Tx,
    ctx: TenantContext,
    versionId: string,
    pins: PublishPins | undefined,
    checks: { checkLedgerPost: boolean; checkedReadTables?: Set<string> } = { checkLedgerPost: false },
  ): Promise<{ version: WorkflowVersionDTO; post: PostCommit[] }> {
    // the caller's `withDdl` runs as wb_ddl: the graph is read and written as wb_app (RLS applies), as in `withTenant`
    const { dto, sync } = await withRole(tx, 'wb_app', async () => {
      const ws = ctx.workspaceId;
      // the workflow's advisory lock FIRST (LIM-UNPUBLISH §6.1): the workflow id is immutable, read it unlocked; then the draft row, the `workflows` row, the previous version
      await lockWorkflowAdvisory(tx, [(await this.graph.version(tx, ws, versionId)).workflow_id]);
      const v = await this.graph.version(tx, ws, versionId, 'update');
      if (v.status !== 'draft') throw locked();

      const g = await this.graph.load(tx, versionId, ws);
      // a workflow that posts to the ledger needs the ledger_post right to be published (checked before the report, so a caller without it learns nothing from the problems)
      gate(await this.gates.gateLedgerPost(tx, ctx, g, checks.checkLedgerPost));
      // the pins are checked first, so a bad one is reported as such and not as a problem of the bindings it would leave
      await this.#checkPins(tx, ws, g, pins);
      gate(await this.gates.gateValidation(tx, ctx, versionId, this.validation, pins));

      gate(await this.gates.gateHubScopesKept(tx, ctx, g, await this.#hubScopeBaseline(tx, ws, v.workflow_id)));
      gate(await this.gates.gateHubScopeStrict(tx, ctx, g));
      gate(await this.gates.gateReadAs(tx, ctx, g, checks.checkedReadTables));
      await this.#pin(tx, ws, g, pins);
      await this.#materialiseEscalations(tx, ws, g);

      const previous = (await tx.selectFrom('workflows').select('published_version_id').where('workspace_id', '=', ws).where('id', '=', v.workflow_id).forUpdate().executeTakeFirstOrThrow())
        .published_version_id;
      // the rules the version calls (Track R Task 56): a new version of one is re-checked against this graph; the archived version no longer is
      await this.usages.replaceFor(tx, ws, { kind: 'workflow_version', id: versionId }, graphRuleRefs(g));
      // a run keeps executing on its own version: the archived one keeps its usages while any run of it is still open
      if (previous && !(await hasOpenRuns(tx, ws, previous))) await this.usages.replaceFor(tx, ws, { kind: 'workflow_version', id: previous }, []);
      if (previous) await tx.updateTable('workflow_versions').set({ status: 'archived' }).where('workspace_id', '=', ws).where('id', '=', previous).execute();
      const published = await tx
        .updateTable('workflow_versions')
        .set({ status: 'published', published_at: sql<string>`now()`, published_by: ctx.actor.userId })
        .where('workspace_id', '=', ws)
        .where('id', '=', versionId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await tx.updateTable('workflows').set({ published_version_id: versionId }).where('workspace_id', '=', ws).where('id', '=', v.workflow_id).execute();
      // state and transition renames made in this draft describe the graph that is published now
      await releaseDraftRenames(tx, ws, versionId);

      const sync: StatusSync | null = g.binding
        ? { workflowId: g.workflow.id, tableId: g.binding.tableId, columnId: g.binding.statusColumnId }
        : null;
      return { dto: toVersionDTO(published), sync };
    });

    const post: PostCommit[] = sync ? [{ name: 'publish.sync_status_column', run: () => this.syncStatusColumn(ctx, versionId, sync, 'publishing') }] : [];
    return { version: dto, post };
  }

  /**
   * The version a publish compares the hub scopes of the new graph with: the published one, else (after an unpublish to none the pointer is null) the
   * latest non-draft version, so the guard is never switched off.
   */
  async #hubScopeBaseline(tx: Tx, ws: string, workflowId: string): Promise<string | null> {
    const pointer = (await tx.selectFrom('workflows').select('published_version_id').where('workspace_id', '=', ws).where('id', '=', workflowId).executeTakeFirstOrThrow()).published_version_id;
    return pointer ?? (await this.graph.latestNonDraft(tx, ws, workflowId))?.id ?? null;
  }

  /** Sync once more on failure, then log at `error` and audit `workflow.status_sync_failed`; never fails the publish (or the unpublish that activated `versionId`). */
  async syncStatusColumn(ctx: TenantContext, versionId: string, sync: StatusSync, what: 'publishing' | 'unpublishing'): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.bindings.syncOptions(ctx, sync.tableId, sync.columnId, sync.workflowId);
        return;
      } catch (err) {
        lastError = err;
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    this.#logger.error(`status column sync failed after ${what} version ${versionId} (retried once): ${message}`);
    try {
      await this.db.withTenant(ctx, (tx) =>
        this.audit.write(tx, ctx, {
          action: 'workflow.status_sync_failed',
          targetType: 'workflow_version',
          targetId: versionId,
          data: { workflowId: sync.workflowId, tableId: sync.tableId, columnId: sync.columnId, error: message.slice(0, 500) },
        }),
      );
    } catch (err) {
      this.#logger.error(`could not audit the failed status sync of version ${versionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Before the locked transaction: the author must be able to `manage` every table a `read_as: workflow` transition
   * reads (`403 missing_permission {permission: 'manage', tableId}`). Returns the table ids checked.
   */
  async #checkReadAsAccess(ctx: TenantContext, versionId: string): Promise<Set<string>> {
    const uses = await this.db.withTenant(ctx, async (tx) => this.gates.readAsUses(tx, ctx, await this.graph.load(tx, versionId, ctx.workspaceId)));
    const checked = new Set<string>();
    for (const u of uses) {
      for (const tableId of u.tableIds) {
        if (checked.has(tableId)) continue;
        if (!(await this.access.effectiveAccess(ctx, tableId)).canManage) {
          throw new PlatformError('missing_permission', 'Reading as the workflow needs manage access to every table the transition reads', { permission: 'manage', tableId });
        }
        checked.add(tableId);
      }
    }
    return checked;
  }

  /**
   * Start form, transition forms and every `FunctionRef` (start checks, transition checks and transforms, emitter
   * transforms) are pinned to the current published version. The graph is still a draft, so the lock trigger admits the writes.
   */
  async #pin(tx: Tx, ws: string, g: GraphSnapshot, pins?: PublishPins): Promise<void> {
    const pinRef = async (ref: FunctionRef): Promise<FunctionRef> => {
      const pinned = pins?.functions?.get(ref.functionId);
      return pinned === undefined ? this.functions.pin(tx, ref, ws) : { ...ref, versionId: pinned };
    };
    const publishedForm = async (formId: string): Promise<string | null> =>
      pins?.forms?.get(formId) ?? (await tx.selectFrom('forms').select('published_version_id').where('workspace_id', '=', ws).where('id', '=', formId).executeTakeFirst())?.published_version_id ?? null;

    const startChecks = [];
    for (const c of g.version.startChecks ?? []) startChecks.push(c.function ? { ...c, function: await pinRef(c.function) } : c);
    await tx
      .updateTable('workflow_versions')
      .set({
        start_checks: json(startChecks),
        start_form_version_id: g.version.startFormId ? await publishedForm(g.version.startFormId) : null,
      })
      .where('workspace_id', '=', ws)
      .where('id', '=', g.version.id)
      .execute();

    for (const t of g.transitions) {
      const checks = [];
      for (const c of t.checks) checks.push(c.function ? { ...c, function: await pinRef(c.function) } : c);
      const transforms = [];
      for (const x of t.transforms) transforms.push('function' in x ? { ...x, function: await pinRef(x.function) } : x);
      const formVersionId = t.formId ? await publishedForm(t.formId) : null;
      // the form that is pinned is the one that must hold no per-row field (it may have changed since the switch was set)
      if (t.bulkCapable && t.formId && formVersionId) await assertBulkCapableForm(tx, ws, t.key, t.formId, formVersionId);
      await tx
        .updateTable('transitions')
        .set({
          checks: json(checks),
          transforms: json(transforms),
          form_version_id: formVersionId,
        })
        .where('workspace_id', '=', ws)
        .where('id', '=', t.id)
        .execute();
    }
    for (const e of g.emitters) {
      if (!e.transform) continue;
      await tx
        .updateTable('emitters')
        .set({ transform: json(await pinRef(e.transform)) })
        .where('workspace_id', '=', ws)
        .where('id', '=', e.id)
        .execute();
    }
  }

  /** Every pin that names a function or form the graph uses must be valid (`#checkPinnedFunction`, `#checkPinnedForm`); pins for anything else are ignored. */
  async #checkPins(tx: Tx, ws: string, g: GraphSnapshot, pins?: PublishPins): Promise<void> {
    if (!pins) return;
    const refs: (FunctionRef | null | undefined)[] = [
      ...(g.version.startChecks ?? []).map((c) => c.function),
      ...(g.binding?.startChecks ?? []).map((c) => c.function),
      ...g.transitions.flatMap((t) => [...t.checks.map((c) => c.function), ...t.transforms.map((x) => ('function' in x ? x.function : undefined))]),
      ...g.emitters.map((e) => e.transform),
    ];
    const functionIds = new Set(refs.flatMap((r) => (r ? [r.functionId] : [])));
    const formIds = new Set([g.version.startFormId, ...g.transitions.map((t) => t.formId)].filter((id): id is string => !!id));
    for (const [functionId, versionId] of pins.functions ?? []) if (functionIds.has(functionId)) await this.#checkPinnedFunction(tx, ws, functionId, versionId);
    for (const [formId, versionId] of pins.forms ?? []) if (formIds.has(formId)) await this.#checkPinnedForm(tx, ws, formId, versionId);
  }

  /** A pinned function version must be a published version of that function (not archived) in this workspace: `422 invalid_definition`. */
  async #checkPinnedFunction(tx: Tx, ws: string, functionId: string, versionId: string): Promise<void> {
    const ok = await tx
      .selectFrom('function_versions as v')
      .innerJoin('functions as f', (j) => j.onRef('f.workspace_id', '=', 'v.workspace_id').onRef('f.id', '=', 'v.function_id'))
      .select('v.id')
      .where('v.workspace_id', '=', ws)
      .where('v.function_id', '=', functionId)
      .where('v.id', '=', versionId)
      .where('v.status', '=', 'published')
      .where('f.archived_at', 'is', null)
      .executeTakeFirst();
    if (!ok) this.#badPin('function', 'A pinned function version is not a published version of that function');
  }

  /** A pinned form version must be a published version of that form (not archived) in this workspace: `422 invalid_definition`. */
  async #checkPinnedForm(tx: Tx, ws: string, formId: string, versionId: string): Promise<void> {
    const ok = await tx
      .selectFrom('form_versions as v')
      .innerJoin('forms as f', (j) => j.onRef('f.workspace_id', '=', 'v.workspace_id').onRef('f.id', '=', 'v.form_id'))
      .select('v.id')
      .where('v.workspace_id', '=', ws)
      .where('v.form_id', '=', formId)
      .where('v.id', '=', versionId)
      .where('v.status', '=', 'published')
      .where('f.archived_at', 'is', null)
      .executeTakeFirst();
    if (!ok) this.#badPin('form', 'A pinned form version is not a published version of that form');
  }

  #badPin(path: string, message: string): never {
    throw new PlatformError('invalid_definition', message, { problems: [{ level: 'error', code: 'invalid_definition', path, message }] });
  }

  /**
   * One `state_timers` row per transition with `escalate_after_hours`: key `escalate:<transitionKey>`, action
   * `escalate`, `after_minutes = hours × 60`, the transition's `escalation_roles`, on its from-state (a transition
   * from anywhere gets one per non-terminal state). Rows of that shape already on the draft (copied from the previous
   * version) are replaced, so a republish neither duplicates nor keeps a stale timer.
   */
  async #materialiseEscalations(tx: Tx, ws: string, g: GraphSnapshot): Promise<void> {
    await tx
      .deleteFrom('state_timers')
      .where('workspace_id', '=', ws)
      .where('version_id', '=', g.version.id)
      .where('action', '=', 'escalate')
      .where('key', 'like', 'escalate:%')
      .execute();
    const stateByKey = new Map(g.states.map((s) => [s.key, s]));
    const open = g.states.filter((s) => s.kind === 'initial' || s.kind === 'normal');
    for (const t of g.transitions) {
      if (t.escalateAfterHours == null) continue;
      const from = t.fromStateKey === '' ? open : [stateByKey.get(t.fromStateKey)].filter((s) => s !== undefined);
      for (const s of from) {
        await tx
          .insertInto('state_timers')
          .values({
            workspace_id: ws,
            version_id: g.version.id,
            state_id: s.id,
            key: `escalate:${t.key}`,
            after_minutes: t.escalateAfterHours * 60,
            action: 'escalate',
            transition_key: t.key,
            roles: t.escalationRoles,
          })
          .execute();
      }
    }
  }
}
