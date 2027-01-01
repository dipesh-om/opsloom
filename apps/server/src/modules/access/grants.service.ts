// GrantsService (02-interfaces.md §3 AccessModule; track-k-access-workspace.md Task 11). Table, column and module
// access grants (spec §5.3, rule 7): `table_access`/`module_access`/`column_access` hold only rows; the RBAC checks
// (`manage_access`, rule 7), scope validation and audit trail live here. Every write happens in one `withTenant`
// transaction with `AuditService.write`, and the request's `effectiveAccess` cache (Task 10) is cleared afterwards so
// a later read in the same request never serves access computed before this write.
import { randomUUID } from 'node:crypto';
import {
  type AccessLevel,
  type ColumnAccessLevel,
  type AttributeDefinitionDTO,
  type ColumnAccess,
  type ColumnAccessInput,
  type JsonLogic,
  type ModuleAccessGrant,
  type ModuleAccessGrantInput,
  ROLE_KEY_RE,
  type TableAccessDTO,
  type TableAccessGrant,
  type TableAccessGrantInput,
  type TableAction,
  TableActionEnum,
  type TableMeta,
} from '@wb/types';
import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { MASKABLE_TYPES } from '../../common/access/column-levels';
import { PlatformError } from '../../common/errors';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { type PostCommit, runPostCommit } from '../../common/post-commit';
import { type TenantContext, tryGetRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { memberAuthOf } from '../workspace/permission.service';
import { assertAccessGrantable, type MemberAuth } from '../workspace/rbac';
import { assertUsedSourcesLive, usedAttributeKeys } from '../workspace/attribute-source';
import { AuditService } from '../workspace/audit.service';
import { loadTableMeta } from './interim/table-catalog';
import { assertNoRuleCalls, validateScope } from './scope';

interface TableAccessRow {
  id: string;
  tableId: string;
  roleKey: string;
  actions: TableAction[];
  scopes: unknown;
}

interface ModuleAccessRow {
  id: string;
  moduleId: string;
  roleKey: string;
  actions: TableAction[];
  scopes: unknown;
}

const mapTableGrant = (r: TableAccessRow): TableAccessGrant => ({
  id: r.id,
  tableId: r.tableId,
  roleKey: r.roleKey,
  actions: r.actions,
  scopes: (r.scopes as TableAccessGrant['scopes']) ?? {},
});

const mapModuleGrant = (r: ModuleAccessRow): ModuleAccessGrant => ({
  id: r.id,
  moduleId: r.moduleId,
  roleKey: r.roleKey,
  actions: r.actions,
  scopes: (r.scopes as ModuleAccessGrant['scopes']) ?? {},
});

/** Dedupes and orders an actions array in catalog order, so stored grants and their audit rows are canonical regardless of client input order. */
function canonicalActions(actions: readonly TableAction[]): TableAction[] {
  const set = new Set(actions);
  return TableActionEnum.options.filter((a) => set.has(a));
}

/** A scope key naming an action the grant doesn't hold (spec Task 11: "a scope for an action not granted → validation_failed"). */
function assertScopeKeysMatchActions(actions: readonly TableAction[], scopes: Partial<Record<TableAction, JsonLogic | null>>): void {
  const allowed = new Set(actions);
  for (const key of Object.keys(scopes)) {
    if (!allowed.has(key as TableAction)) {
      throw new PlatformError('validation_failed', `"${key}" is not one of the granted actions.`, { action: key });
    }
  }
}

/**
 * A grant that holds `delete` and gives `create` or `edit` a scope, but names no `delete` scope: an absent scope means every row, so the role could
 * delete rows its edit scope keeps it from changing. Refused, so the author says which they mean (`delete: null` is every row, on purpose).
 * Only a write is refused: a stored grant keeps the reach it has.
 */
function assertDeleteScopeDeclared(actions: readonly TableAction[], scopes: Partial<Record<TableAction, JsonLogic | null>>): void {
  if (!actions.includes('delete') || 'delete' in scopes) return;
  if (scopes.create == null && scopes.edit == null) return;
  throw new PlatformError('validation_failed', 'A grant that scopes create or edit and holds delete needs a delete scope: with none, the role may delete every row. Set scopes.delete (null means every row).', { action: 'delete' });
}

/** Clears the request's `effectiveAccess` cache (Task 10) so a later read in the same request recomputes. */
function invalidateAccessCache(): void {
  tryGetRequestContext()?.accessCache?.clear();
}

/** The cache invalidation as post-commit work: handed back by the `…InTx` helpers, run only after the caller's transaction committed. */
export const accessCachePostCommit = (): PostCommit => ({ name: 'access-cache-invalidate', run: async () => invalidateAccessCache() });

@Injectable()
export class GrantsService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  /** `GET /v1/tables/:id/access` → grants, explicit column levels and the table's module defaults. */
  async getTableAccess(ctx: TenantContext, tableId: string): Promise<TableAccessDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const table = await loadTableMeta(tx, tableId);
      const [grants, columns, inherited] = await Promise.all([
        this.#tableGrantRows(tx, ctx.workspaceId, tableId),
        this.#columnAccessRows(tx, ctx.workspaceId, tableId),
        this.#moduleGrantRows(tx, ctx.workspaceId, table.table.moduleId),
      ]);
      return { grants, columns, inherited };
    });
  }

  /**
   * `PUT /v1/tables/:id/access/:roleKey`: role must exist (`unknown_role`), every scope key must name a granted
   * action (`validation_failed`), each scope compiles against the table + one level of link metas and the
   * workspace's attribute definitions (`validateScope`: `scope_not_compilable` / `unknown_attribute`), then rule 7
   * (`assertAccessGrantable`: `not_grantable`). `actions: []` stores an explicit empty grant (the module default is off for that role until the grant is deleted).
   */
  async putTableGrant(ctx: TenantContext, tableId: string, roleKey: string, input: TableAccessGrantInput): Promise<TableAccessGrant> {
    this.#precheckGrant(roleKey, input);
    const { grant, post } = await this.db.withTenant(ctx, (tx) => this.putTableGrantInTx(tx, ctx, tableId, roleKey, input));
    await runPostCommit(post);
    return grant;
  }

  /**
   * Transaction-composable `putTableGrant`: inside the caller's transaction, NO permission check (the route checks `manage_access`; a caller of
   * this helper must have checked it). A non-user actor is refused with `forbidden`: `#callerAuth` needs the caller's membership (`memberAuthOf`). Config apply passes rule 7 as a real admin user (a key acts as its creator); there is no exemption. Rule 7 (`assertAccessGrantable`, a rule about the caller's own membership)
   * and every other validation still run, with the same errors. Lock order: the table row (`for no key update`, parent) FIRST, before the grant
   * and the table metadata are read; a caller composing several tables takes them in table-id order. Returns the access-cache invalidation as
   * post-commit work: the caller runs it after its commit (never on a rollback).
   */
  async putTableGrantInTx(tx: Transaction<DB>, ctx: TenantContext, tableId: string, roleKey: string, input: TableAccessGrantInput): Promise<{ grant: TableAccessGrant; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    this.#precheckGrant(roleKey, input);
    const actions = canonicalActions(input.actions);
    await this.#lockTable(tx, ctx.workspaceId, tableId);
    const caller = this.#callerAuth(ctx);
    await this.#assertRoleExists(tx, ctx.workspaceId, roleKey);

    const scopeEntries = Object.entries(input.scopes).filter((e): e is [string, JsonLogic] => e[1] != null);
    if (scopeEntries.length > 0) {
      const table = await loadTableMeta(tx, tableId);
      const links = await this.#linksFor(tx, table);
      const attrs = await this.#attributeDefs(tx, ctx.workspaceId);
      await assertUsedSourcesLive(tx, ctx.workspaceId, attrs, usedAttributeKeys(scopeEntries.map((e) => e[1])));
      for (const [, scope] of scopeEntries) validateScope(scope, table, links, attrs);
    }

    assertAccessGrantable(caller, roleKey);

    // An empty `actions` is stored, not deleted (SP-CB-04): the role's own table grant exists and holds nothing, so the module default no
    // longer shows through for it. DELETE is the way back to the module default.
    const before = await this.#tableGrantRow(tx, ctx.workspaceId, tableId, roleKey);
    const row = await sql<TableAccessRow>`
      insert into public.table_access (workspace_id, table_id, role_key, actions, scopes)
      values (${ctx.workspaceId}::uuid, ${tableId}::uuid, ${roleKey}, ${actions}::text[], ${JSON.stringify(input.scopes)}::jsonb)
      on conflict (workspace_id, table_id, role_key) do update set actions = excluded.actions, scopes = excluded.scopes
      returning id, table_id as "tableId", role_key as "roleKey", actions, scopes`.execute(tx);
    const after: TableAccessGrant = mapTableGrant(row.rows[0]);

    await this.audit.write(tx, ctx, { action: 'access.table', targetType: 'table_access', targetId: tableId, data: { roleKey, before, after } });
    return { grant: after, post: [accessCachePostCommit()] };
  }

  /** `DELETE /v1/tables/:id/access/:roleKey`: rule 7, then delete (idempotent); audited with `after: null`. */
  async deleteTableGrant(ctx: TenantContext, tableId: string, roleKey: string): Promise<void> {
    this.#assertRoleKeyShape(roleKey);
    const { post } = await this.db.withTenant(ctx, (tx) => this.deleteTableGrantInTx(tx, ctx, tableId, roleKey));
    await runPostCommit(post);
  }

  /**
   * Transaction-composable `deleteTableGrant`: NO permission check (the route checks `manage_access`); rule 7 still applies. A non-user actor is refused with `forbidden` (see `putTableGrantInTx`). Lock order: the
   * table row (`for no key update`) FIRST, then the grant is read. Returns the access-cache invalidation as post-commit work.
   */
  async deleteTableGrantInTx(tx: Transaction<DB>, ctx: TenantContext, tableId: string, roleKey: string): Promise<{ post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    this.#assertRoleKeyShape(roleKey);
    await this.#lockTable(tx, ctx.workspaceId, tableId);
    const caller = this.#callerAuth(ctx);
    assertAccessGrantable(caller, roleKey);
    const before = await this.#tableGrantRow(tx, ctx.workspaceId, tableId, roleKey);
    if (before) {
      await sql`
        delete from public.table_access
        where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid and role_key = ${roleKey}`.execute(tx);
    }
    await this.audit.write(tx, ctx, { action: 'access.table', targetType: 'table_access', targetId: tableId, data: { roleKey, before, after: null } });
    return { post: [accessCachePostCommit()] };
  }

  /**
   * `PUT /v1/tables/:id/column-access`: every `columnId` must belong to this table (`validation_failed`), every
   * `roleKey` must exist (`unknown_role`) and pass rule 7 (`not_grantable`), `level: null` deletes (inherit).
   * Returns the table's full `ColumnAccess[]` (not just the changed rows). Audited `access.column` with the list of
   * `{columnId, roleKey, before, after}` changes.
   */
  async putColumnAccess(ctx: TenantContext, tableId: string, input: ColumnAccessInput[]): Promise<ColumnAccess[]> {
    const { columns, post } = await this.db.withTenant(ctx, (tx) => this.putColumnAccessInTx(tx, ctx, tableId, input));
    await runPostCommit(post);
    return columns;
  }

  /**
   * Transaction-composable `putColumnAccess`: NO permission check (the route checks `manage_access`); rule 7 and every validation still run. A non-user actor is refused with `forbidden` (see `putTableGrantInTx`).
   * Lock order: the table row (`for no key update`, parent) FIRST, before the table metadata and the existing column levels are read; the
   * `column_access` rows are then written in input order under that lock. Returns the table's full `ColumnAccess[]` and the access-cache
   * invalidation as post-commit work.
   */
  async putColumnAccessInTx(tx: Transaction<DB>, ctx: TenantContext, tableId: string, input: ColumnAccessInput[]): Promise<{ columns: ColumnAccess[]; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    await this.#lockTable(tx, ctx.workspaceId, tableId);
    const caller = this.#callerAuth(ctx);
    const table = await loadTableMeta(tx, tableId);
    const byId = new Map(table.table.columns.map((c) => [c.id, c]));
    for (const item of input) {
      if (!byId.has(item.columnId)) {
        throw new PlatformError('validation_failed', `Column ${item.columnId} does not belong to this table.`, { columnId: item.columnId });
      }
    }

    // one entry per (column, role): two entries for the same pair (masked → hidden, hidden → read) would hide a lift from the audit
    const pairs = new Set<string>();
    for (const item of input) {
      const pair = `${item.columnId}:${item.roleKey}`;
      if (pairs.has(pair)) throw new PlatformError('validation_failed', `Column ${item.columnId} is listed twice for role "${item.roleKey}".`, { columnId: item.columnId, roleKey: item.roleKey });
      pairs.add(pair);
    }
    for (const item of input) {
      const col = byId.get(item.columnId)!;
      if (item.level === 'masked' && !(MASKABLE_TYPES.has(col.type) && !col.isSystem && !col.calc)) {
        throw new PlatformError('mask_not_supported', `Column "${col.key}" can't be masked: only text, number and contact columns that aren't calculated or built in can.`, { columnId: col.id });
      }
    }

    // a config-data table has no masked or hidden column (its rows go into a package file): the flip and every column change keep it so
    if (table.table.dataRole === 'config') {
      const restricted = input.filter((i) => i.level === 'masked' || i.level === 'hidden').map((i) => byId.get(i.columnId)!.key);
      if (restricted.length > 0) throw new PlatformError('invalid_definition', 'This table cannot hold config data', { reason: 'config_personal_column', columns: [...new Set(restricted)].sort() });
    }

    const roleKeys = [...new Set(input.map((i) => i.roleKey))];
    for (const roleKey of roleKeys) {
      this.#assertRoleKeyShape(roleKey);
      await this.#assertRoleExists(tx, ctx.workspaceId, roleKey);
    }
    for (const roleKey of roleKeys) assertAccessGrantable(caller, roleKey);

    const changes: { columnId: string; roleKey: string; before: ColumnAccessLevel | null; after: ColumnAccessLevel | null }[] = [];
    for (const item of input) {
      const beforeRows = await sql<{ level: ColumnAccessLevel }>`
        select level from public.column_access
        where workspace_id = ${ctx.workspaceId}::uuid and column_id = ${item.columnId}::uuid and role_key = ${item.roleKey}`.execute(tx);
      const before = beforeRows.rows[0]?.level ?? null;
      if (item.level === null) {
        if (before !== null) {
          await sql`
            delete from public.column_access
            where workspace_id = ${ctx.workspaceId}::uuid and column_id = ${item.columnId}::uuid and role_key = ${item.roleKey}`.execute(tx);
        }
      } else {
        await sql`
          insert into public.column_access (workspace_id, table_id, column_id, role_key, level)
          values (${ctx.workspaceId}::uuid, ${tableId}::uuid, ${item.columnId}::uuid, ${item.roleKey}, ${item.level})
          on conflict (workspace_id, column_id, role_key) do update set level = excluded.level`.execute(tx);
      }
      changes.push({ columnId: item.columnId, roleKey: item.roleKey, before, after: item.level });
    }

    if (changes.length > 0) {
      await this.audit.write(tx, ctx, { action: 'access.column', targetType: 'column_access', targetId: tableId, data: { changes } });
    }
    // a column going from masked to readable (read, edit or inherit) shows its real values to that role: audited on its own, per role
    const lifted = new Map<string, string[]>();
    for (const c of changes) {
      if (c.before === 'masked' && c.after !== 'masked' && c.after !== 'hidden') {
        lifted.set(c.roleKey, [...(lifted.get(c.roleKey) ?? []), byId.get(c.columnId)!.key]);
      }
    }
    // any exit from masked (also to hidden, which a later save can widen unseen) is recorded on its own, per role
    const removed = new Map<string, { key: string; to: ColumnAccessLevel | null }[]>();
    for (const c of changes) {
      if (c.before === 'masked' && c.after !== 'masked') removed.set(c.roleKey, [...(removed.get(c.roleKey) ?? []), { key: byId.get(c.columnId)!.key, to: c.after }]);
    }
    for (const [roleKey, columns] of removed) {
      columns.sort((x, y) => x.key.localeCompare(y.key));
      await this.audit.write(tx, ctx, { action: 'access.mask_removed', targetType: 'column_access', targetId: tableId, data: { tableId, roleKey, columns } });
    }
    for (const [roleKey, columnKeys] of lifted) {
      await this.audit.write(tx, ctx, { action: 'access.mask_lifted', targetType: 'column_access', targetId: tableId, data: { tableId, columnKeys: columnKeys.sort(), roleKey } });
    }
    return { columns: await this.#columnAccessRows(tx, ctx.workspaceId, tableId), post: [accessCachePostCommit()] };
  }

  /** `GET /v1/modules/:id/access` → every role grant on the module. */
  async getModuleAccess(ctx: TenantContext, moduleId: string): Promise<ModuleAccessGrant[]> {
    return this.db.withTenant(ctx, (tx) => this.#moduleGrantRows(tx, ctx.workspaceId, moduleId));
  }

  /**
   * `PUT /v1/modules/:id/access/:roleKey`: role must exist, each scope compiles against **every** table of the
   * module (the first failing table names itself in the error), then rule 7. `actions: []` deletes the grant.
   */
  async putModuleGrant(ctx: TenantContext, moduleId: string, roleKey: string, input: ModuleAccessGrantInput): Promise<ModuleAccessGrant> {
    this.#precheckGrant(roleKey, input);
    const { grant, post } = await this.db.withTenant(ctx, (tx) => this.putModuleGrantInTx(tx, ctx, moduleId, roleKey, input));
    await runPostCommit(post);
    return grant;
  }

  /**
   * Transaction-composable `putModuleGrant`: NO permission check (the route checks `manage_access`); rule 7 and every validation still run. A non-user actor is refused with `forbidden` (see `putTableGrantInTx`).
   * Lock order: the module row (`for no key update`, parent) FIRST, before the module's tables and the grant are read; the tables are then
   * read in key order. Returns the access-cache invalidation as post-commit work.
   */
  async putModuleGrantInTx(tx: Transaction<DB>, ctx: TenantContext, moduleId: string, roleKey: string, input: ModuleAccessGrantInput): Promise<{ grant: ModuleAccessGrant; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    this.#precheckGrant(roleKey, input);
    const actions = canonicalActions(input.actions);
    await this.#lockModule(tx, ctx.workspaceId, moduleId);
    const caller = this.#callerAuth(ctx);
    await this.#assertRoleExists(tx, ctx.workspaceId, roleKey);

    const scopeEntries = Object.entries(input.scopes).filter((e): e is [string, JsonLogic] => e[1] != null);
    if (scopeEntries.length > 0) {
      const tables = await this.#moduleTables(tx, ctx.workspaceId, moduleId);
      const attrs = await this.#attributeDefs(tx, ctx.workspaceId);
      await assertUsedSourcesLive(tx, ctx.workspaceId, attrs, usedAttributeKeys(scopeEntries.map((e) => e[1])));
      for (const table of tables) {
        const links = await this.#linksFor(tx, table);
        for (const [, scope] of scopeEntries) {
          try {
            validateScope(scope, table, links, attrs);
          } catch (e) {
            if (e instanceof PlatformError) throw new PlatformError(e.code, `Table "${table.table.key}": ${e.message}`, e.details);
            throw e;
          }
        }
      }
    }

    assertAccessGrantable(caller, roleKey);

    const before = await this.#moduleGrantRow(tx, ctx.workspaceId, moduleId, roleKey);
    let after: ModuleAccessGrant | null;
    if (actions.length === 0) {
      if (before) {
        await sql`
          delete from public.module_access
          where workspace_id = ${ctx.workspaceId}::uuid and module_id = ${moduleId}::uuid and role_key = ${roleKey}`.execute(tx);
      }
      after = null;
    } else {
      const row = await sql<ModuleAccessRow>`
        insert into public.module_access (workspace_id, module_id, role_key, actions, scopes)
        values (${ctx.workspaceId}::uuid, ${moduleId}::uuid, ${roleKey}, ${actions}::text[], ${JSON.stringify(input.scopes)}::jsonb)
        on conflict (workspace_id, module_id, role_key) do update set actions = excluded.actions, scopes = excluded.scopes
        returning id, module_id as "moduleId", role_key as "roleKey", actions, scopes`.execute(tx);
      after = mapModuleGrant(row.rows[0]);
    }

    await this.audit.write(tx, ctx, { action: 'access.module', targetType: 'module_access', targetId: moduleId, data: { roleKey, before, after } });
    return { grant: after ?? { id: before?.id ?? randomUUID(), moduleId, roleKey, actions: [], scopes: {} }, post: [accessCachePostCommit()] };
  }

  // ---------------------------------------------------------------- helpers

  /** The checks that need no read: role key shape, scope keys against actions, no rule call in any scope (before any read, whatever the number of tables). */
  #precheckGrant(roleKey: string, input: { actions: readonly TableAction[]; scopes: Partial<Record<TableAction, JsonLogic | null>> }): void {
    this.#assertRoleKeyShape(roleKey);
    assertScopeKeysMatchActions(input.actions, input.scopes);
    assertDeleteScopeDeclared(input.actions, input.scopes);
    for (const scope of Object.values(input.scopes)) if (scope != null) assertNoRuleCalls(scope);
  }

  // Global lock order of the cross-kind helpers: data_tables → modules → workflow_versions → workflows → transitions → reports (see `reports/report-lock.ts`).
  /** Parent lock of the table's access rows (grants and column levels): serialises writers of one table, and is taken BEFORE they are read. `for no key update` leaves the FK key-share locks of other inserts alone. A missing table locks nothing (the later statements answer as before). */
  async #lockTable(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    await sql`select 1 from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid for no key update`.execute(tx);
  }

  /** Parent lock of the module's grants, taken BEFORE they and the module's tables are read. */
  async #lockModule(tx: Transaction<DB>, ws: string, moduleId: string): Promise<void> {
    await sql`select 1 from public.modules where workspace_id = ${ws}::uuid and id = ${moduleId}::uuid for no key update`.execute(tx);
  }

  #assertRoleKeyShape(roleKey: string): void {
    if (!ROLE_KEY_RE.test(roleKey)) throw new PlatformError('unknown_role', `"${roleKey}" is not a valid role key.`, { key: roleKey });
  }

  /** The caller's membership as the RBAC rules read it (TenantGuard already filled `ctx.actor`; no I/O). */
  #callerAuth(ctx: TenantContext): MemberAuth {
    const m = memberAuthOf(ctx);
    if (!m) throw new PlatformError('forbidden', 'Not allowed');
    return m;
  }

  async #assertRoleExists(tx: Transaction<DB>, ws: string, roleKey: string): Promise<void> {
    const r = await sql`select 1 from public.workspace_roles where workspace_id = ${ws}::uuid and key = ${roleKey}`.execute(tx);
    if (r.rows.length === 0) throw new PlatformError('unknown_role', `There is no role "${roleKey}" in this workspace.`, { key: roleKey });
  }

  /** One level of link traversal (`compileScope`/`validateScope`'s contract): the target `TableMeta` of every link column. */
  async #linksFor(tx: Transaction<DB>, table: TableMeta): Promise<Map<string, TableMeta>> {
    const links = new Map<string, TableMeta>();
    for (const col of table.columnsByKey.values()) {
      if (col.type === 'link' && col.linkTableId) links.set(col.key, await loadTableMeta(tx, col.linkTableId));
    }
    return links;
  }

  async #attributeDefs(tx: Transaction<DB>, ws: string): Promise<AttributeDefinitionDTO[]> {
    const r = await sql<AttributeDefinitionDTO>`
      select key, label, type, options, options_source as source, position from public.workspace_attributes where workspace_id = ${ws}::uuid
      order by position for share`.execute(tx);
    return r.rows;
  }

  async #moduleTables(tx: Transaction<DB>, ws: string, moduleId: string): Promise<TableMeta[]> {
    const ids = await sql<{ id: string }>`
      select id from public.data_tables where workspace_id = ${ws}::uuid and module_id = ${moduleId}::uuid
      order by key`.execute(tx);
    const out: TableMeta[] = [];
    for (const r of ids.rows) out.push(await loadTableMeta(tx, r.id));
    return out;
  }

  async #tableGrantRow(tx: Transaction<DB>, ws: string, tableId: string, roleKey: string): Promise<TableAccessGrant | null> {
    const r = await sql<TableAccessRow>`
      select id, table_id as "tableId", role_key as "roleKey", actions, scopes
      from public.table_access where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and role_key = ${roleKey}`.execute(tx);
    return r.rows[0] ? mapTableGrant(r.rows[0]) : null;
  }

  async #tableGrantRows(tx: Transaction<DB>, ws: string, tableId: string): Promise<TableAccessGrant[]> {
    const r = await sql<TableAccessRow>`
      select id, table_id as "tableId", role_key as "roleKey", actions, scopes
      from public.table_access where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid
      order by role_key`.execute(tx);
    return r.rows.map(mapTableGrant);
  }

  async #moduleGrantRow(tx: Transaction<DB>, ws: string, moduleId: string, roleKey: string): Promise<ModuleAccessGrant | null> {
    const r = await sql<ModuleAccessRow>`
      select id, module_id as "moduleId", role_key as "roleKey", actions, scopes
      from public.module_access where workspace_id = ${ws}::uuid and module_id = ${moduleId}::uuid and role_key = ${roleKey}`.execute(tx);
    return r.rows[0] ? mapModuleGrant(r.rows[0]) : null;
  }

  async #moduleGrantRows(tx: Transaction<DB>, ws: string, moduleId: string): Promise<ModuleAccessGrant[]> {
    const r = await sql<ModuleAccessRow>`
      select id, module_id as "moduleId", role_key as "roleKey", actions, scopes
      from public.module_access where workspace_id = ${ws}::uuid and module_id = ${moduleId}::uuid
      order by role_key`.execute(tx);
    return r.rows.map(mapModuleGrant);
  }

  /** SP1-08c: every module and table grant of the workspace, in the order the per-object reads give (role key). `manage_access` is checked by the route. */
  async allGrants(ctx: TenantContext): Promise<{ moduleGrants: ModuleAccessGrant[]; tableGrants: TableAccessGrant[] }> {
    return this.db.withTenant(ctx, async (tx) => {
      const mods = await sql<ModuleAccessRow>`
        select id, module_id as "moduleId", role_key as "roleKey", actions, scopes
        from public.module_access where workspace_id = ${ctx.workspaceId}::uuid order by module_id, role_key`.execute(tx);
      const tabs = await sql<TableAccessRow>`
        select id, table_id as "tableId", role_key as "roleKey", actions, scopes
        from public.table_access where workspace_id = ${ctx.workspaceId}::uuid order by table_id, role_key`.execute(tx);
      return { moduleGrants: mods.rows.map(mapModuleGrant), tableGrants: tabs.rows.map(mapTableGrant) };
    });
  }

  async #columnAccessRows(tx: Transaction<DB>, ws: string, tableId: string): Promise<ColumnAccess[]> {
    const r = await sql<ColumnAccess>`
      select table_id as "tableId", column_id as "columnId", role_key as "roleKey", level
      from public.column_access where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid
      order by column_id, role_key`.execute(tx);
    return r.rows;
  }
}
