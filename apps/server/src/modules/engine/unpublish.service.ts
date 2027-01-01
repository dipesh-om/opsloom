import { Injectable } from '@nestjs/common';
import type { UnpublishGate, UnpublishPreview, UnpublishWorkflowVersionRequest, UnpublishWorkflowVersionResult } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { PlatformError } from '../../common/errors';
import { runPostCommit, type PostCommit } from '../../common/post-commit';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { RuleUsages } from '../rules/usages';
import { withRole } from '../tables/ddl/ddl-executor';
import { AuditService } from '../workspace/audit.service';
import { type GateResult, ActivationGates, auditWriteFailures } from './activation-gates';
import { missingStateKeys, pickFallback } from './fallback';
import { type GraphSnapshot, GraphRepo, toVersionDTO } from './graph.repo';
import { countOpenRuns, PublishService, type StatusSync } from './publish.service';
import { graphRuleRefs } from './rule-binding';
import { ValidateService } from './validate.service';
import { lockWorkflowVersions } from './version-locks';

type Tx = Transaction<DB>;
type Requested = 'auto' | 'none';

export interface UnpublishOptions {
  fallback: Requested;
  /** A note for the audit entry only; cut to 500 characters. It is user-supplied text: a UI must render it as text, never as markup. */
  reason?: string;
  source: 'api' | 'config_apply';
  /**
   * The caller acts as an API key (config apply with a key): a fallback that reads as the workflow (`read_as`) is refused with
   * `403 principal_cannot_grant`, exactly as `PublishService.assertReadAsManageInTx` refuses a publish. Unset for a person.
   */
  key?: boolean;
}

export type UnpublishResult = UnpublishWorkflowVersionResult;

/** The audit note is cut to this many characters here too (the request schema enforces it at the edge; config apply calls the service directly). */
export const MAX_REASON_LENGTH = 500;

/** The outcome of looking at the fallback: the candidate, its graph, and the gates it failed (empty: it can be activated). */
interface FallbackEvaluation {
  candidate: { id: string; version: number } | null;
  graph: GraphSnapshot | null;
  failed: UnpublishGate[];
}

const noopAudit = { write: async (): Promise<void> => undefined } as unknown as AuditService;

const json = (rows: { kind: string; n: string }[]): Record<string, number> => Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));

/**
 * Unpublish (LIM-UNPUBLISH spec §3-§8): retires one published version, moves the workflow's pointer to the fallback (the previous published version,
 * if the publish gates let it be activated as the actor) or to none, and leaves the status column sync for after the commit. Open runs are untouched:
 * they finish on the retired version. One transaction, locks in the single global order (`lockWorkflowVersions`: the workflow's advisory lock, the
 * draft, the other versions by id `for no key update`, the `workflows` row `for update`), so it cannot deadlock with publish, createDraft, rollbackTo,
 * the column rename or a start.
 */
@Injectable()
export class UnpublishService {
  constructor(
    private readonly db: DbService,
    private readonly graph: GraphRepo,
    private readonly validation: ValidateService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly usages: RuleUsages,
    private readonly gates: ActivationGates,
    private readonly publisher: PublishService,
  ) {}

  /** `publish_workflows` or `can_publish` on the workflow. A refused call (403, 409) writes nothing. */
  async unpublish(ctx: TenantContext, versionId: string, req: Partial<Pick<UnpublishWorkflowVersionRequest, 'fallback' | 'reason'>> = {}): Promise<UnpublishResult> {
    await this.#requirePublishRight(ctx, versionId);
    const { result, post } = await this.db.withTenant(ctx, (tx) => this.unpublishInTx(tx, ctx, versionId, { fallback: req.fallback ?? 'auto', reason: req.reason, source: 'api' }));
    // never throws: a failing status sync is logged and audited by the sync itself, and the unpublish stays
    await runPostCommit(post);
    return result;
  }

  /**
   * `unpublish` inside the caller's transaction (config apply, which composes it with its other changes): NO permission check here. The caller must
   * hold the publish right (`publish_workflows`, or `can_publish` on the workflow); `unpublish` checks it, and the apply checks `publish_workflows`
   * before it gets here. `post` holds the status column sync, for the caller to run once its own transaction committed. The fallback gates run as the
   * actor of `ctx` (an owner lands on a ledger-posting fallback, a member without `ledger_post` lands on none).
   *
   * Audit exception (spec §8): when the fallback would sidestep a hub scope and the actor is not an owner or admin, the gate `hub_scope_bypass` writes its
   * `workflow.hub_scope_bypass` row (`outcome: 'refused'`, target = the fallback version) in ITS OWN transaction, as a refused publish does. That row is
   * committed even though the unpublish itself succeeds (landing on none, `skipped: ['hub_scope_bypass']`) and is not undone by the gates' savepoint:
   * it records that activating the fallback was refused, and fails closed on the audit (if it cannot be written, the unpublish fails). Because it is
   * outside the transaction, a retry of an unpublish that rolled back later, or a concurrent call, can leave a second identical row.
   */
  async unpublishInTx(tx: Tx, ctx: TenantContext, versionId: string, opts: UnpublishOptions): Promise<{ result: UnpublishResult; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    // the caller's `withDdl` runs as wb_ddl: the graph is read and written as wb_app (RLS applies), as in `withTenant`
    return withRole(tx, 'wb_app', async () => {
      const ws = ctx.workspaceId;
      // the workflow id is immutable: read it unlocked, then take the locks in the global order and read the rest under them
      const workflowId = (await this.graph.version(tx, ws, versionId)).workflow_id;
      await lockWorkflowVersions(tx, ws, [workflowId], 'write');
      const v = await this.graph.version(tx, ws, versionId);
      const pointer = (await tx.selectFrom('workflows').select('published_version_id').where('workspace_id', '=', ws).where('id', '=', workflowId).executeTakeFirstOrThrow()).published_version_id;
      const openRuns = await countOpenRuns(tx, ws, versionId);

      if (v.status === 'retired') {
        const current = pointer ? await this.graph.version(tx, ws, pointer) : null;
        return {
          result: {
            changed: false,
            version: toVersionDTO(v),
            published: current ? { id: current.id, version: current.version } : null,
            fallback: { requested: opts.fallback, versionId: null, version: null, skipped: null },
            openRuns,
            statusSync: 'none',
          },
          post: [],
        };
      }
      if (v.status !== 'published') throw new PlatformError('conflict', 'Only a published version can be unpublished', { reason: 'not_published', status: v.status });
      if (pointer !== versionId) throw new PlatformError('conflict', 'The workflow does not point at this version', { reason: 'pointer_mismatch' });

      const fb: FallbackEvaluation = opts.fallback === 'auto' ? await this.#evaluateFallback(tx, ctx, this.gates, v.workflow_id, v.id, v.version, true, opts.key === true || ctx.actor.apiKeyId != null) : { candidate: null, graph: null, failed: [] };
      const active = fb.candidate !== null && fb.failed.length === 0 && fb.graph !== null ? { ...fb.candidate, graph: fb.graph } : null;

      const retired = await tx.updateTable('workflow_versions').set({ status: 'retired' }).where('workspace_id', '=', ws).where('id', '=', versionId).returningAll().executeTakeFirstOrThrow();
      if (active) {
        await tx.updateTable('workflow_versions').set({ status: 'published' }).where('workspace_id', '=', ws).where('id', '=', active.id).execute();
        await tx.updateTable('workflows').set({ published_version_id: active.id }).where('workspace_id', '=', ws).where('id', '=', workflowId).execute();
      } else {
        await tx.updateTable('workflows').set({ published_version_id: null }).where('workspace_id', '=', ws).where('id', '=', workflowId).execute();
      }
      // a run keeps executing on its own version: the retired one keeps its rule usages while any run of it is open
      if (openRuns === 0) await this.usages.replaceFor(tx, ws, { kind: 'workflow_version', id: versionId }, []);

      const binding = await this.graph.binding(tx, ws, workflowId);
      const invokers = await this.#enabledInvokers(tx, ws, workflowId);
      await this.audit.write(tx, ctx, {
        action: 'workflow.unpublished',
        targetType: 'workflow_version',
        targetId: versionId,
        data: {
          workflowId,
          version: v.version,
          fallbackVersionId: active?.id ?? null,
          fallbackVersion: active?.version ?? null,
          requested: opts.fallback,
          openRuns,
          boundTableId: binding?.tableId ?? null,
          startPolicy: binding?.startPolicy ?? null,
          enabledInvokers: invokers,
          ...(opts.reason !== undefined ? { reason: opts.reason.slice(0, MAX_REASON_LENGTH) } : {}),
          source: opts.source,
        },
      });
      if (fb.candidate && fb.failed.length > 0) {
        await this.audit.write(tx, ctx, {
          action: 'workflow.unpublish_fallback_skipped',
          targetType: 'workflow_version',
          targetId: versionId,
          data: { workflowId, version: v.version, gates: fb.failed, candidateVersion: fb.candidate.version },
        });
      }

      const sync: StatusSync | null = active && binding ? { workflowId, tableId: binding.tableId, columnId: binding.statusColumnId } : null;
      const post: PostCommit[] = sync && active ? [{ name: 'unpublish.sync_status_column', run: () => this.publisher.syncStatusColumn(ctx, active.id, sync, 'unpublishing') }] : [];
      return {
        result: {
          changed: true,
          version: toVersionDTO(retired),
          published: active ? { id: active.id, version: active.version } : null,
          fallback: {
            requested: opts.fallback,
            versionId: active?.id ?? null,
            version: active?.version ?? null,
            skipped: fb.candidate && fb.failed.length > 0 ? { gates: fb.failed } : null,
          },
          openRuns,
          statusSync: post.length > 0 ? 'queued' : 'none',
        },
        post,
      };
    });
  }

  /**
   * What `auto` would do for a published version, read only (needs the publish right): the same result shape with `changed: false`, plus the bound table
   * and the enabled invokers. Locks `for share` and writes nothing that survives (the gates run with an audit writer that drops its entries, and the
   * rule-usage registration of the fallback runs in the gates' savepoint, which is rolled back), so it answers `validation` for an archived rule as the
   * commit does. The commit re-evaluates under its own locks, so a publish that lands in between changes the outcome, not the preview.
   * Cost: `lockWorkflowVersions` in `share` mode takes the workflow's advisory lock SHARED (`pg_advisory_xact_lock_shared`), so two previews (and
   * rename dry runs) do not wait for each other, but a preview still waits for a publish, createDraft, rollbackTo or unpublish of the same workflow in
   * flight, and those wait for the previews that hold it. It does not block runs or starts. Callers should not poll it. (Its refused `hub_scope_bypass`
   * audit goes through the dropped audit writer too, so a preview writes no audit row at all.)
   */
  async preview(ctx: TenantContext, versionId: string): Promise<UnpublishPreview> {
    await this.#requirePublishRight(ctx, versionId);
    return this.db.withTenant(ctx, (tx) =>
      withRole(tx, 'wb_app', async () => {
        const ws = ctx.workspaceId;
        const workflowId = (await this.graph.version(tx, ws, versionId)).workflow_id;
        await lockWorkflowVersions(tx, ws, [workflowId], 'share');
        const v = await this.graph.version(tx, ws, versionId);
        const pointer = (await tx.selectFrom('workflows').select('published_version_id').where('workspace_id', '=', ws).where('id', '=', workflowId).executeTakeFirstOrThrow()).published_version_id;
        const openRuns = await countOpenRuns(tx, ws, versionId);
        const binding = await this.graph.binding(tx, ws, workflowId);
        const enabledInvokers = await this.#enabledInvokers(tx, ws, workflowId);
        if (v.status !== 'published' && v.status !== 'retired') throw new PlatformError('conflict', 'Only a published version can be unpublished', { reason: 'not_published', status: v.status });
        if (v.status === 'published' && pointer !== versionId) throw new PlatformError('conflict', 'The workflow does not point at this version', { reason: 'pointer_mismatch' });
        const preview = new ActivationGates(this.db, noopAudit);
        const fb: FallbackEvaluation = v.status === 'published' ? await this.#evaluateFallback(tx, ctx, preview, workflowId, v.id, v.version, false, false) : { candidate: null, graph: null, failed: [] };
        const lands = fb.candidate !== null && fb.failed.length === 0 ? fb.candidate : null;
        const current = v.status === 'retired' && pointer ? await this.graph.version(tx, ws, pointer) : null;
        return {
          changed: false,
          version: toVersionDTO(v),
          published: lands ?? (current ? { id: current.id, version: current.version } : null),
          fallback: {
            requested: 'auto',
            versionId: lands?.id ?? null,
            version: lands?.version ?? null,
            skipped: fb.candidate && fb.failed.length > 0 ? { gates: fb.failed } : null,
          },
          openRuns,
          statusSync: lands && binding ? 'queued' : 'none',
          boundTable: binding ? { tableId: binding.tableId, startPolicy: binding.startPolicy, autoStarts: binding.startPolicy !== 'manual' } : null,
          enabledInvokers,
        } satisfies UnpublishPreview;
      }),
    );
  }

  async #requirePublishRight(ctx: TenantContext, versionId: string): Promise<void> {
    // the right is read before the unpublish transaction opens (it reads in its own transaction); an unknown or invisible version is 404
    const pre = await this.db.withTenant(ctx, (tx) => this.graph.version(tx, ctx.workspaceId, versionId));
    if (!(await this.access.workflowRights(ctx, pre.workflow_id)).canPublish) {
      throw new PlatformError('missing_permission', 'You need the publish_workflows permission or publish access to this workflow', { permission: 'publish_workflows' });
    }
  }

  /**
   * Picks the fallback and runs every gate on it as the actor, collecting ALL failing codes (not only the first). The gates write the audit entries a
   * publish writes for the same facts, so the whole run sits in a savepoint that is rolled back when any gate fails: a fallback that is not
   * activated leaves no `workflow.read_as` / `workflow.ledger_post` / `workflow.hub_scope_changed` rows behind. (A refused `hub_scope_bypass` is
   * audited by its gate in its own transaction, as a refused publish is, and stays; see `unpublishInTx`.) When everything passes, the candidate's rule
   * usages are registered here, inside the savepoint (`register`: kept on commit, always undone for a preview), so a rule that was archived since
   * turns into the gate `validation` instead of failing the unpublish.
   */
  async #evaluateFallback(tx: Tx, ctx: TenantContext, gates: ActivationGates, workflowId: string, retiredId: string, retiredVersion: number, register: boolean, key: boolean): Promise<FallbackEvaluation> {
    const ws = ctx.workspaceId;
    const rows = await tx.selectFrom('workflow_versions').select(['id', 'version', 'status', 'published_at']).where('workspace_id', '=', ws).where('workflow_id', '=', workflowId).execute();
    const candidate = pickFallback(
      rows.map((r) => ({ id: r.id, version: r.version, status: r.status, publishedAt: r.published_at === null ? null : String(r.published_at) })),
      retiredVersion,
    );
    if (!candidate) return { candidate: null, graph: null, failed: [] };

    const g = await this.graph.load(tx, candidate.id, ws);
    const failed: UnpublishGate[] = [];
    await sql`savepoint wb_unpublish_gates`.execute(tx);
    try {
      /**
       * Runs one gate and notes its code. A gate that throws a `PlatformError` after an earlier gate already failed is ignored: the later gates read a
       * graph the earlier one found broken (e.g. a version that no longer validates), and the answer is already "none". Anything else (a SQL error, an
       * error on the first failure, a failed write of the gate's own refusal audit) is rethrown, never swallowed: it rolls the whole unpublish back.
       */
      const run = async (gate: () => Promise<GateResult>): Promise<void> => {
        try {
          const r = await gate();
          if (!r.ok) failed.push(r.code);
        } catch (err) {
          if (failed.length === 0 || !(err instanceof PlatformError) || auditWriteFailures.has(err)) throw err;
        }
      };
      await run(() => gates.gateValidation(tx, ctx, candidate.id, this.validation));
      await run(() => gates.gateHubScopesKept(tx, ctx, g, retiredId));
      await run(() => gates.gateHubScopeStrict(tx, ctx, g));
      await run(() => gates.gateLedgerPost(tx, ctx, g, true));
      await run(() => this.#gateReadAs(tx, ctx, gates, g, key));
      try {
        if (!(await this.#openRunStatesKept(tx, ws, workflowId, candidate.id, g))) failed.push('open_run_states');
      } catch (err) {
        if (failed.length === 0 || !(err instanceof PlatformError)) throw err;
      }
      // preview runs the same rule-usage check as the commit (so an archived rule shows as `validation`); the savepoint rollback below undoes the write
      if (failed.length === 0) {
        try {
          await this.usages.replaceFor(tx, ws, { kind: 'workflow_version', id: candidate.id }, graphRuleRefs(g));
        } catch (err) {
          if (!(err instanceof PlatformError) || err.code !== 'invalid_definition') throw err;
          failed.push('validation');
        }
      }
      if (failed.length > 0 || !register) await sql`rollback to savepoint wb_unpublish_gates`.execute(tx);
      await sql`release savepoint wb_unpublish_gates`.execute(tx);
    } catch (err) {
      // the caller (config apply) keeps using its transaction: undo the gates' writes and free the savepoint before the error goes up
      await sql`rollback to savepoint wb_unpublish_gates`.execute(tx);
      await sql`release savepoint wb_unpublish_gates`.execute(tx);
      throw err;
    }
    return { candidate, graph: g, failed };
  }

  /** `read_as: workflow` needs manage access to every table the activated version reads, as the actor; then the gate audits each read. */
  async #gateReadAs(tx: Tx, ctx: TenantContext, gates: ActivationGates, g: GraphSnapshot, key: boolean): Promise<GateResult> {
    // an API key never decides what a workflow reads as itself (a human does): ANY use is refused, as in `PublishService.assertReadAsManageInTx`.
    // This throws (not a gate code), so it rolls the whole unpublish back; the key can ask for `fallback: none`.
    const uses = await gates.readAsUses(tx, ctx, g);
    if (key && uses.length > 0) throw new PlatformError('forbidden', 'An API key cannot activate a version that reads as the workflow', { reason: 'principal_cannot_grant' });
    const checked = new Set<string>();
    for (const u of uses) {
      for (const tableId of u.tableIds) {
        if (checked.has(tableId)) continue;
        if (!(await this.access.effectiveAccessIn(tx, ctx.actor, tableId)).canManage) return { ok: false, code: 'read_as', details: { tableId } };
        checked.add(tableId);
      }
    }
    return gates.gateReadAs(tx, ctx, g, checked);
  }

  /** The gate `open_run_states` (spec §5.3): every state key of every other version with an open run exists in the fallback. */
  async #openRunStatesKept(tx: Tx, ws: string, workflowId: string, fallbackId: string, fallback: GraphSnapshot): Promise<boolean> {
    const open = await tx
      .selectFrom('workflow_runs')
      .select('version_id')
      .distinct()
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .where('status', '=', 'running')
      .where('version_id', '<>', fallbackId)
      .execute();
    if (open.length === 0) return true;
    const states = await tx
      .selectFrom('states')
      .select(['version_id', 'key'])
      .where('workspace_id', '=', ws)
      .where('version_id', 'in', open.map((o) => o.version_id))
      .execute();
    const byVersion = new Map<string, string[]>();
    for (const s of states) byVersion.set(s.version_id, [...(byVersion.get(s.version_id) ?? []), s.key]);
    return missingStateKeys([...byVersion.values()], fallback.states.map((s) => s.key)).length === 0;
  }

  /** Enabled invokers of the workflow by kind (counts only). */
  async #enabledInvokers(tx: Tx, ws: string, workflowId: string): Promise<Record<string, number>> {
    const rows = await tx
      .selectFrom('invokers')
      .select(['kind', sql<string>`count(*)`.as('n')])
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .where('enabled', '=', true)
      .groupBy('kind')
      .orderBy('kind')
      .execute();
    return json(rows);
  }
}
