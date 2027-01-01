// ExplainService (02-interfaces.md §3 AccessModule; track-k-access-workspace.md Task 13). "View as" and "why can't
// they?" (spec §5.5 explain, §5.6 "View as", §8 access_explain "view-as = enforcement"). The boolean/level decisions
// in every reason come from the same functions enforcement uses — `AccessService.accessFor` (actions, columns,
// transitions), `rowMatches` (per action, when a rowId is given — this also reproduces `assertRow`'s "view"
// existence-hiding rule, since `rowMatches('view')` already folds in `access.rowPredicate.view`), and `locksFor`
// (workflow-access.service.ts) for state column locks. The only things computed *here* are the raw
// `table_access`/`module_access`/`column_access`/transition-definition rows (and the row's own current status
// values, fed into `locksFor`) needed to attribute a decision to a specific role in the "because" text — never a
// second implementation of the allow/deny logic itself.
//
// `WorkflowAccessService.lockedColumns(ctx, table, row)` isn't called directly for the state-lock reasons: it always
// re-derives `canManage` through `AccessService.effectiveAccess(ctx, tableId)`, which (a) requires `ctx.actor` to be
// a real authenticated user (`DbService.withTenant`'s `claimsFor` throws for `{kind:'user', userId: null}` — exactly
// what a `{roleKey}` view-as subject is) and (b) is cached per request keyed only by `tableId`, so calling it with a
// subject's synthetic identity would risk poisoning the caller's own `effectiveAccess` cache for the rest of the
// request. Both hazards are sidestepped by sourcing the `canManage` bypass from the subject's own `accessFor` result
// (already computed) and calling `locksFor` directly (the same pure function `lockedColumns` wraps) on the admin
// caller's own transaction, which every workspace member with `manage_access` may always read regardless of the
// subject's row-scope.
import { Injectable } from '@nestjs/common';
import {
  type AccessLevel,
  type ColumnAccess,
  type EffectiveAccess,
  type ExplainResult,
  type ResolvedAccess,
  type TableAction,
  TableActionEnum,
  type TableMeta,
  type ViewAsSubject,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { tableRef } from '../tables/ddl/physical';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AccessService } from './access.service';
import { loadTableMeta } from './interim/table-catalog';
import { levelOf, maskedColumnsAfterLocks } from '../../common/access/column-levels';
import { columnLevelsWithVia } from './levels';
import { locksFor, type StateLock } from './workflow-access.service';

const TABLE_ACTIONS: readonly TableAction[] = TableActionEnum.options;

const q = (ident: string): string => `"${ident.replaceAll('"', '""')}"`;

type ReasonSubject = 'action' | 'column' | 'transition';
interface Reason {
  subject: ReasonSubject;
  key: string;
  allowed: boolean;
  because: string;
}

/** Which grant (of a subject's role) supplies an action — "table grant" always wins over "module default" for that role. */
type GrantSource = 'table grant' | 'module default';
interface GrantInfo {
  actions: TableAction[];
  source: GrantSource;
}

@Injectable()
export class ExplainService {
  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
  ) {}

  /**
   * `POST /v1/tables/:id/explain` (`manage_access`). `subject.userId` must be an **active** member of the table's
   * workspace (`not_found` otherwise — same code a hidden/missing resource answers, so this endpoint never confirms
   * or denies whether an id belongs to someone outside the caller's workspace); `subject.roleKey` must be a role that
   * exists in the workspace (`unknown_role`). Owner is special-cased in the attribution text only ("granted by role
   * owner (table grant)", "editable/readable via role owner"): `AccessService.resolve` gives owner full access
   * without ever consulting `table_access`/`module_access`, so there is no real grant row to point to — "table
   * grant" is the documented, consistent stand-in (Task 13 deliverable: "pick something and test it").
   */
  async explain(ctx: TenantContext, tableId: string, rowId: string | null, subject: ViewAsSubject): Promise<ExplainResult> {
    const ws = ctx.workspaceId;

    return this.db.withWorker(ws, ctx.requestId, async (tx) => {
      const subjectRoles = await this.resolveSubjectRoles(tx, ws, subject);
      const table = await loadTableMeta(tx, tableId);
      const access = await this.access.accessFor(ws, subject, tableId);

      const grantByRole = await this.loadGrantByRole(tx, tableId, table.table.moduleId, subjectRoles);
      const explicitColumnAccess = await this.loadColumnAccess(tx, tableId);

      const actionReasons = await this.actionReasons(tx, ws, tableId, table, rowId, access, subjectRoles, grantByRole);
      const columnReasons = await this.columnReasons(tx, ws, table, rowId, access, subjectRoles, grantByRole, explicitColumnAccess);
      const transitionReasons = await this.transitionReasons(tx, table, access, subjectRoles);

      const effective: EffectiveAccess = {
        tableId: access.tableId,
        actions: access.actions,
        columns: access.columns,
        transitions: access.transitions,
        startable: access.startable,
        canManage: access.canManage,
      };
      const listNotes = (await this.access.derivedListNotes(tx, ws, subject, tableId)).map(
        (because): Reason => ({ subject: 'action', key: 'derived_lists', allowed: true, because }),
      );
      return { access: effective, reasons: [...actionReasons, ...columnReasons, ...transitionReasons, ...listNotes] };
    });
  }

  // ---------------------------------------------------------------- subject validation

  private async resolveSubjectRoles(tx: Transaction<DB>, ws: string, subject: ViewAsSubject): Promise<string[]> {
    if ('roleKey' in subject) {
      const r = await sql`select 1 from public.workspace_roles where workspace_id = ${ws}::uuid and key = ${subject.roleKey}`.execute(tx);
      if (r.rows.length === 0) throw new PlatformError('unknown_role', `There is no role "${subject.roleKey}" in this workspace.`, { key: subject.roleKey });
      return [subject.roleKey];
    }
    const r = await sql<{ role: string; roleKeys: string[]; status: string }>`
      select role, role_keys as "roleKeys", status from public.workspace_members
      where workspace_id = ${ws}::uuid and user_id = ${subject.userId}::uuid`.execute(tx);
    const m = r.rows[0];
    if (!m || m.status !== 'active') throw new PlatformError('not_found', 'Not found');
    return [m.role, ...m.roleKeys];
  }

  // ---------------------------------------------------------------- raw grant/column-access provenance (attribution text only)

  /** For each of `subjectRoles`: its grant's actions and whether it comes from a table grant or the module default. */
  private async loadGrantByRole(tx: Transaction<DB>, tableId: string, moduleId: string, subjectRoles: string[]): Promise<Map<string, GrantInfo>> {
    const map = new Map<string, GrantInfo>();
    if (subjectRoles.includes('owner')) map.set('owner', { actions: [...TABLE_ACTIONS], source: 'table grant' });

    const moduleRows = await sql<{ roleKey: string; actions: TableAction[] }>`
      select role_key as "roleKey", actions from public.module_access
      where module_id = ${moduleId}::uuid and role_key = any(${subjectRoles}::text[])`.execute(tx);
    for (const r of moduleRows.rows) map.set(r.roleKey, { actions: r.actions, source: 'module default' });

    // A table grant fully replaces the module default for that role (AccessService.resolve: `tableGrants.get(role) ?? moduleGrants.get(role)`).
    const tableRows = await sql<{ roleKey: string; actions: TableAction[] }>`
      select role_key as "roleKey", actions from public.table_access
      where table_id = ${tableId}::uuid and role_key = any(${subjectRoles}::text[])`.execute(tx);
    for (const r of tableRows.rows) map.set(r.roleKey, { actions: r.actions, source: 'table grant' });

    return map;
  }

  private async loadColumnAccess(tx: Transaction<DB>, tableId: string): Promise<ColumnAccess[]> {
    const r = await sql<{ tableId: string; columnId: string; roleKey: string; level: AccessLevel }>`
      select table_id as "tableId", column_id as "columnId", role_key as "roleKey", level
      from public.column_access where table_id = ${tableId}::uuid`.execute(tx);
    return r.rows;
  }

  /** `accessFor({roleKey})` per subject role — used only to attribute *which* role's own scope matches a given row. */
  private async perRoleAccess(ws: string, tableId: string, subjectRoles: string[]): Promise<Map<string, ResolvedAccess>> {
    const entries = await Promise.all([...new Set(subjectRoles)].map(async (r) => [r, await this.access.accessFor(ws, { roleKey: r }, tableId)] as const));
    return new Map(entries);
  }

  // ---------------------------------------------------------------- action reasons

  private async actionReasons(
    tx: Transaction<DB>,
    ws: string,
    tableId: string,
    table: TableMeta,
    rowId: string | null,
    access: ResolvedAccess,
    subjectRoles: string[],
    grantByRole: Map<string, GrantInfo>,
  ): Promise<Reason[]> {
    const perRole = rowId == null ? null : await this.perRoleAccess(ws, tableId, subjectRoles);
    const reasons: Reason[] = [];

    for (const action of TABLE_ACTIONS) {
      if (!access.actions.includes(action)) {
        reasons.push({ subject: 'action', key: action, allowed: false, because: `no role grants ${action}` });
        continue;
      }
      if (rowId == null) {
        const role = this.attributeAction(action, subjectRoles, grantByRole);
        const source = grantByRole.get(role)?.source ?? 'table grant';
        reasons.push({ subject: 'action', key: action, allowed: true, because: `granted by role ${role} (${source})` });
        continue;
      }
      // Same function enforcement uses: `rowMatches` for 'view' already folds in `access.rowPredicate.view`, i.e.
      // `assertRow`'s existence-hiding rule for view (missing row / another tenant's row -> allowed: false, not an error).
      const matched = await this.access.rowMatches(tx, access, table, rowId, action);
      if (!matched) {
        reasons.push({ subject: 'action', key: action, allowed: false, because: `row is outside every ${action} scope` });
        continue;
      }
      const role = await this.attributeRowMatch(tx, table, rowId, action, subjectRoles, perRole!);
      reasons.push({ subject: 'action', key: action, allowed: true, because: `row matches the ${action} scope of role ${role}` });
    }
    return reasons;
  }

  private attributeAction(action: TableAction, subjectRoles: string[], grantByRole: Map<string, GrantInfo>): string {
    for (const role of subjectRoles) {
      if (grantByRole.get(role)?.actions.includes(action)) return role;
    }
    return subjectRoles[0] ?? 'member'; // defensive: access.actions already confirmed the action is granted
  }

  private async attributeRowMatch(
    tx: Transaction<DB>,
    table: TableMeta,
    rowId: string,
    action: TableAction,
    subjectRoles: string[],
    perRole: Map<string, ResolvedAccess>,
  ): Promise<string> {
    for (const role of subjectRoles) {
      const roleAccess = perRole.get(role);
      if (roleAccess?.actions.includes(action) && (await this.access.rowMatches(tx, roleAccess, table, rowId, action))) return role;
    }
    return subjectRoles[0] ?? 'member';
  }

  // ---------------------------------------------------------------- column reasons

  private async columnReasons(
    tx: Transaction<DB>,
    ws: string,
    table: TableMeta,
    rowId: string | null,
    access: ResolvedAccess,
    subjectRoles: string[],
    grantByRole: Map<string, GrantInfo>,
    explicitColumnAccess: ColumnAccess[],
  ): Promise<Reason[]> {
    const grants = subjectRoles.map((roleKey) => ({ roleKey, actions: grantByRole.get(roleKey)?.actions ?? [] }));
    const withVia = columnLevelsWithVia(table, grants, explicitColumnAccess);

    const locked: Record<string, StateLock> =
      rowId != null && !access.canManage && table.table.workflows.length > 0 ? await this.lockedColumnsFor(tx, ws, table, rowId) : {};

    const visibleMasks = access.maskedColumns && maskedColumnsAfterLocks(access.maskedColumns, Object.fromEntries(Object.entries(locked).map(([k, l]) => [k, l.level])));
    const reasons: Reason[] = [];
    for (const [key, col] of table.columnsByKey) {
      if (col.deletedAt) continue;
      const level = levelOf(access.columns, key);
      const mask = visibleMasks && Object.hasOwn(visibleMasks, key) ? withVia[key]?.masked : undefined;
      if (access.maskedColumns && Object.hasOwn(access.maskedColumns, key) && !mask && locked[key]) {
        reasons.push({ subject: 'column', key, allowed: false, because: `locked in state ${locked[key]!.state}` });
        continue;
      }
      if (mask) {
        reasons.push({ subject: 'column', key, allowed: false, because: `masked via role ${mask.via} (the value is hidden unless a role reads it)` });
        continue;
      }
      if (level === 'hidden') {
        reasons.push({ subject: 'column', key, allowed: false, because: 'hidden for every role' });
        continue;
      }
      const lock = locked[key];
      if (lock) {
        reasons.push({ subject: 'column', key, allowed: lock.level !== 'hidden', because: `locked in state ${lock.state}` });
        continue;
      }
      const via = withVia[key]?.via ?? subjectRoles[0] ?? 'member';
      reasons.push({ subject: 'column', key, allowed: true, because: level === 'edit' ? `editable via role ${via}` : `readable via role ${via}` });
    }
    return reasons;
  }

  /**
   * `locksFor` needs the row's *current* status-column values keyed by status column key (`statuses`); loading that
   * one row is the only thing done here — the lookup and "hidden beats read" merge itself lives in `locksFor`
   * (`workflow-access.service.ts`, see this file's header for why `WorkflowAccessService.lockedColumns` isn't called
   * directly).
   */
  private async lockedColumnsFor(tx: Transaction<DB>, ws: string, table: TableMeta, rowId: string): Promise<Record<string, StateLock>> {
    const idToKey = new Map<string, string>();
    const idToPhysical = new Map<string, string>();
    for (const col of table.columnsByKey.values()) {
      idToKey.set(col.id, col.key);
      idToPhysical.set(col.id, col.physicalName);
    }

    const statusCols = table.table.workflows
      .map((b) => ({ key: idToKey.get(b.statusColumnId), physical: idToPhysical.get(b.statusColumnId) }))
      .filter((c): c is { key: string; physical: string } => !!c.key && !!c.physical);
    if (statusCols.length === 0) return {};

    const selectList = statusCols.map((c) => `${q(c.physical)} as ${q(c.key)}`).join(', ');
    const { rel, guard } = tableRef(table);
    const rows = await sql<Record<string, string | null>>`select ${sql.raw(selectList)} from ${rel} where ${guard} and id = ${rowId}::uuid`.execute(tx);
    const statuses = rows.rows[0] ?? {};
    return locksFor(tx, ws, table, statuses);
  }

  // ---------------------------------------------------------------- transition reasons

  /**
   * One reason per transition of every workflow bound to `table` (published version). `allowed` comes straight from
   * `access.transitions` (`AccessService.resolve`'s own `allowedRoles ∩ effective roles` filter); only the
   * attributed role name is looked up here.
   */
  private async transitionReasons(tx: Transaction<DB>, table: TableMeta, access: ResolvedAccess, subjectRoles: string[]): Promise<Reason[]> {
    const rows = await sql<{ workflowId: string; key: string; allowedRoles: string[] }>`
      select tw.workflow_id as "workflowId", t.key, t.allowed_roles as "allowedRoles"
      from public.table_workflows tw
      join public.workflows w on w.id = tw.workflow_id and w.workspace_id = tw.workspace_id
      join public.transitions t on t.version_id = w.published_version_id and t.workspace_id = w.workspace_id
      where tw.table_id = ${table.table.id}::uuid and w.published_version_id is not null`.execute(tx);

    return rows.rows.map((t): Reason => {
      const allowed = (access.transitions[t.workflowId] ?? []).some((x) => x.key === t.key);
      if (!allowed) return { subject: 'transition', key: t.key, allowed: false, because: 'no role may fire it' };
      const role = subjectRoles.find((r) => t.allowedRoles.includes(r)) ?? subjectRoles[0] ?? 'member';
      return { subject: 'transition', key: t.key, allowed: true, because: `role ${role} may fire it` };
    });
  }
}
