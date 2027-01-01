import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { isDeepStrictEqual } from 'node:util';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { scopeRefs } from '../access/scope/refs';
import { ledgerPostFacts } from '../ledger/ledger-post-validate';
import { hasPermission } from '../tables/permission';
import { AuditService } from '../workspace/audit.service';
import { memberAuthOf } from '../workspace/permission.service';
import { isAdmin } from '../workspace/rbac';
import { invalidDefinition } from './graph-check';
import type { GraphSnapshot } from './graph.repo';
import { START_READ_AS_KEY, startCheckReadKeys, tableIdsOfKeys } from './start-check-reads';
import type { PublishPins, ValidateService } from './validate.service';

type Tx = Transaction<DB>;

export type GateCode = 'validation' | 'hub_scope' | 'hub_scope_bypass' | 'ledger_post' | 'read_as';
/** A gate's answer: it passes, or it refuses with its code and details (codes, keys and counts only). It throws only on infrastructure errors. */
export type GateResult = { ok: true } | { ok: false; code: GateCode; details: Record<string, unknown> };
type Refused = Extract<GateResult, { ok: false }>;

/** One `read_as: workflow` transition and the tables its function bindings read. */
export interface ReadAsUse {
  transitionKey: string;
  tableIds: string[];
}

const OK: GateResult = { ok: true };
const refuse = (code: GateCode, details: Record<string, unknown> = {}): Refused => ({ ok: false, code, details });

/**
 * The error `PublishService` throws for a refused gate: exactly the `PlatformError` publish threw before the gates were extracted
 * (same code, message and details), so every existing assertion on publish holds.
 */
export function gateError(r: Refused): PlatformError {
  const d = r.details;
  switch (r.code) {
    case 'validation':
      return invalidDefinition(d.problems as never);
    case 'hub_scope':
      return new PlatformError('not_grantable', 'Only an owner or admin can publish a version that changes or drops the hub scope of a transition.', { transitions: d.transitions });
    case 'hub_scope_bypass':
      return new PlatformError('not_grantable', 'Only an owner or admin can publish a version where a transition sidesteps a hub scope: an unscoped transition between the same states as a scoped one, or one that writes a column the scope reads.', {
        reason: 'hub_scope_bypass',
        transitions: d.transitions,
      });
    case 'ledger_post':
      return new PlatformError('missing_permission', 'Missing permission ledger_post', { permission: 'ledger_post' });
    case 'read_as':
      return new PlatformError('conflict', 'The workflow changed while it was being published; try again');
  }
}

/** Errors thrown by a gate's own refusal-audit write: a caller that tolerates later gate errors (the unpublish fallback) must still let these through. */
export const auditWriteFailures = new WeakSet<object>();

/**
 * The checks a version must pass before it becomes the published one, as functions over a loaded graph (LIM-UNPUBLISH spec §5.3): shared by
 * `PublishService` and the unpublish fallback, which activates an old version and must hold it to the same gates. A gate acts as the actor of
 * `ctx` (no permission shortcuts), writes the audit entries a publish writes for the same facts, and answers `{ ok: false }` instead of throwing.
 */
@Injectable()
export class ActivationGates {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  /** No error-level problem for the version as a published one. `pins`: validate against those function and form versions, as a publish with pins will pin them. */
  async gateValidation(tx: Tx, ctx: TenantContext, versionId: string, validation: Pick<ValidateService, 'reportInTx'>, pins?: PublishPins): Promise<GateResult> {
    const report = await validation.reportInTx(tx, ctx, versionId, pins);
    const errors = report.problems.filter((p) => p.level === 'error');
    return errors.length > 0 ? refuse('validation', { problems: errors }) : OK;
  }

  /**
   * SP-CB-06: a hub scope can be set by `manage_access`, but only an owner or admin may change or drop one. The graph is compared with the version it
   * replaces (`previousVersionId`), by transition key: a scope that is gone or different (a transition deleted and made again, a rollback to an older
   * version, a config package that leaves it out) needs an owner or admin (`hub_scope`), and is audited. A non-user principal (an API key) is never one.
   * `previousVersionId` null: nothing to compare with.
   */
  async gateHubScopesKept(tx: Tx, ctx: TenantContext, g: GraphSnapshot, previousVersionId: string | null): Promise<GateResult> {
    const ws = ctx.workspaceId;
    if (!previousVersionId) return OK;
    const old = await tx
      .selectFrom('transitions as t')
      .leftJoin('states as f', 'f.id', 't.from_state_id')
      .leftJoin('states as o', 'o.id', 't.to_state_id')
      .select(['t.key', 't.hub_scope', 'f.key as from_key', 'o.key as to_key'])
      .where('t.workspace_id', '=', ws)
      .where('t.version_id', '=', previousVersionId)
      .where('t.hub_scope', 'is not', null)
      .execute();
    // A scoped transition that is gone counts as a change (drop now, add it back unscoped in the next version), unless the same scope still guards a
    // transition between the same two states under another key (a rename keeps the row's scope).
    const changed = old
      .map((o) => {
        const now = g.transitions.find((t) => t.key === o.key);
        const renamed = now ? undefined : g.transitions.find((t) => (t.fromStateKey || null) === o.from_key && t.toStateKey === o.to_key && isDeepStrictEqual(t.hubScope ?? null, o.hub_scope));
        return { key: o.key, before: o.hub_scope as unknown, after: (now ? (now.hubScope ?? null) : null) as unknown, same: renamed !== undefined };
      })
      .filter((c) => !c.same && !isDeepStrictEqual(c.before, c.after));
    if (changed.length === 0) return OK;
    const m = memberAuthOf(ctx);
    if (!m || !isAdmin(m)) return refuse('hub_scope', { transitions: changed.map((c) => c.key) });
    await this.audit.write(tx, ctx, { action: 'workflow.hub_scope_changed', targetType: 'workflow_version', targetId: g.version.id, data: { workflowId: g.workflow.id, transitions: changed.map((c) => ({ key: c.key, before: c.before, after: c.after })) } });
    return OK;
  }

  /**
   * Hub scope, strict: a version that lets the scope be sidestepped is activated only by an owner or admin (`hub_scope_bypass`, audited as
   * `workflow.hub_scope_bypass` with the outcome `refused` or `allowed`; codes and keys only, no values). A bypass is (a) an unscoped transition (one a user can
   * fire) between the same two states as a scoped one, or (b) a transition that writes a column the scope reads, by a mapping, a transform or an `update_row`
   * effect on the bound table. A refusal is audited in its own transaction, as the caller's rolls back with a throw. Config apply publishes through here too.
   */
  async gateHubScopeStrict(tx: Tx, ctx: TenantContext, g: GraphSnapshot): Promise<GateResult> {
    const scoped = g.transitions.filter((t) => t.hubScope != null);
    if (scoped.length === 0) return OK;
    const columns = new Set(scoped.flatMap((t) => scopeRefs(t.hubScope as never).rowVars.map((v) => v.slice('row.'.length).split('.')[0]!)));
    const pair = (t: { fromStateKey?: string | null; toStateKey: string }): string => `${t.fromStateKey ?? ''}\u0000${t.toStateKey}`;
    const guarded = new Set(scoped.map(pair));
    const tableId = g.binding?.tableId;
    const bypasses: { key: string; via: 'unscoped_duplicate' | 'writes_scoped_column' }[] = [];
    for (const t of g.transitions) {
      const written = [
        ...Object.values(t.mappings ?? {}).flatMap((m) => ('column' in m ? [m.column] : [])),
        ...(t.transforms ?? []).flatMap((x) => Object.values(x.map ?? {}).flatMap((m) => ('column' in m ? [m.column] : []))),
        ...(t.commitEffects ?? []).flatMap((e) => (e.kind === 'update_row' && e.table === tableId ? Object.keys(e.values ?? {}) : [])),
      ];
      if (written.some((c) => columns.has(c))) bypasses.push({ key: t.key, via: 'writes_scoped_column' });
      else if (t.hubScope == null && !t.systemOnly && guarded.has(pair(t))) bypasses.push({ key: t.key, via: 'unscoped_duplicate' });
    }
    if (bypasses.length === 0) return OK;
    const m = memberAuthOf(ctx);
    const data = { workflowId: g.workflow.id, transitions: bypasses };
    if (!m || !isAdmin(m)) {
      try {
        await this.db.withTenant(ctx, (t2) => this.audit.write(t2, ctx, { action: 'workflow.hub_scope_bypass', targetType: 'workflow_version', targetId: g.version.id, data: { ...data, outcome: 'refused' } }));
      } catch (err) {
        if (typeof err === 'object' && err !== null) auditWriteFailures.add(err);
        throw err;
      }
      return refuse('hub_scope_bypass', { transitions: bypasses });
    }
    await this.audit.write(tx, ctx, { action: 'workflow.hub_scope_bypass', targetType: 'workflow_version', targetId: g.version.id, data: { ...data, outcome: 'allowed' } });
    return OK;
  }

  /**
   * A version with a `ledger_post` effect needs the `ledger_post` permission when `check` (`ledger_post`), and is audited as `workflow.ledger_post` with each
   * effect's key and its literal accounts and buckets.
   */
  async gateLedgerPost(tx: Tx, ctx: TenantContext, g: GraphSnapshot, check: boolean): Promise<GateResult> {
    const facts = [
      ...g.transitions.flatMap((t) => ledgerPostFacts(t.commitEffects).map((f) => ({ transitionKey: t.key, ...f }))),
      ...ledgerPostFacts((g.binding ? g.binding.startEffects : g.version.startEffects) ?? []).map((f) => ({ transitionKey: null, ...f })),
    ];
    if (facts.length === 0) return OK;
    if (check && !(await hasPermission(tx, ctx.workspaceId, 'ledger_post'))) return refuse('ledger_post', { permission: 'ledger_post' });
    await this.audit.write(tx, ctx, { action: 'workflow.ledger_post', targetType: 'workflow_version', targetId: g.version.id, data: { workflowId: g.workflow.id, effects: facts } });
    return OK;
  }

  /**
   * The tables read now must be among those whose `manage` was checked (`checked`; else the graph changed in between: `read_as`, retry-safe, nothing was
   * written), then each `read_as: workflow` transition is audited as `workflow.read_as`. `checked` undefined: no earlier check to compare with.
   */
  async gateReadAs(tx: Tx, ctx: TenantContext, g: GraphSnapshot, checked?: Set<string>): Promise<GateResult> {
    const uses = await this.readAsUses(tx, ctx, g);
    for (const u of uses) {
      if (checked && u.tableIds.some((id) => !checked.has(id))) return refuse('read_as', { transitionKey: u.transitionKey });
      await this.audit.write(tx, ctx, {
        action: 'workflow.read_as',
        targetType: 'workflow_version',
        targetId: g.version.id,
        data: { workflowId: g.workflow.id, transitionKey: u.transitionKey, tableIds: u.tableIds },
      });
    }
    return OK;
  }

  /** The `read_as: workflow` transitions of the graph and the tables they read (function bindings; the bound table for a `row` binding without `table`). */
  async readAsUses(tx: Tx, ctx: TenantContext, g: GraphSnapshot): Promise<ReadAsUse[]> {
    const uses: ReadAsUse[] = [];
    for (const t of g.transitions.filter((x) => x.readAs === 'workflow')) {
      const keys = new Set<string>();
      let readsBoundTable = false;
      for (const ref of [...t.checks.map((c) => c.function), ...t.transforms.map((x) => ('function' in x ? x.function : undefined))]) {
        for (const b of ref?.bindings ?? []) {
          if (b.kind === 'row' && !b.table) readsBoundTable = true;
          if (b.kind === 'row' || b.kind === 'lookup' || b.kind === 'query') if (b.table) keys.add(b.table);
          if (b.kind === 'schema') for (const k of b.tables ?? (b.table ? [b.table] : [])) keys.add(k);
        }
      }
      const ids = new Set<string>();
      if (readsBoundTable && g.binding) ids.add(g.binding.tableId);
      if (keys.size > 0) {
        const rows = await sql<{ id: string }>`
          select id from public.data_tables
          where workspace_id = ${ctx.workspaceId}::uuid and archived_at is null and key = any(${[...keys]}::text[])`.execute(tx);
        for (const r of rows.rows) ids.add(r.id);
      }
      uses.push({ transitionKey: t.key, tableIds: [...ids].sort() });
    }
    // start checks (the version's and the binding's) read their Functions' own bound tables as the workflow
    const startIds = await tableIdsOfKeys(tx, ctx.workspaceId, startCheckReadKeys([...(g.version.startChecks ?? []), ...(g.binding?.startChecks ?? [])]));
    if (startIds.length > 0) uses.push({ transitionKey: START_READ_AS_KEY, tableIds: startIds });
    return uses;
  }
}
