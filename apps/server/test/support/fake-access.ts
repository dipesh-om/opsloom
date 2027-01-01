import type { AccessLevel, ResolvedAccess, TableAction, TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import { ROW_ACCESS, type RowAccessPort, type RowStatuses } from '../../src/common/access/row-access.port';
import type { Actor, TenantContext } from '../../src/common/request-context';
import type { DB } from '../../src/db/schema.generated';
import { adminSql } from './db';
import { SEED, type SeedUser } from './tokens';

// 02-interfaces.md §10: FakeRowAccess, bound over ROW_ACCESS with overrideProvider (A, B until K merges).

const MEMBER_ACTIONS: TableAction[] = ['view', 'create', 'edit', 'delete'];

/**
 * Test double for the `ROW_ACCESS` port. `grant(user, tableId, partial)` overrides the named fields of that user's
 * access to that table; everything else comes from the delegate (normally the app's real `AccessService`, set
 * with `delegateTo` after the app booted) or, without one, a plain member's access (view/create/edit/delete, all
 * rows, no column overrides).
 *
 *   const fake = new FakeRowAccess();
 *   t = await createTestApp({ providers: [fake.provider()] });
 *   fake.delegateTo(t.app.get(AccessService));
 *   fake.grant('carol', table.id, { actions: [] });
 */
export class FakeRowAccess implements RowAccessPort {
  #grants = new Map<string, Partial<ResolvedAccess>>();
  #delegate: RowAccessPort | null = null;
  /** Every `effectiveAccess` call since the last `reset()`, so a test can assert how many lookups a request made. */
  readonly calls: string[] = [];

  /** `{provide: ROW_ACCESS, useValue: this}` for `createTestApp({providers})`. */
  provider(): { provide: symbol; useValue: FakeRowAccess } {
    return { provide: ROW_ACCESS, useValue: this };
  }

  delegateTo(port: RowAccessPort | null): this {
    this.#delegate = port;
    return this;
  }

  grant(user: SeedUser, tableId: string, access: Partial<ResolvedAccess>): this {
    this.#grants.set(keyOf(SEED.users[user], tableId), access);
    return this;
  }

  reset(): void {
    this.#grants.clear();
    this.calls.length = 0;
  }

  async effectiveAccess(ctx: TenantContext, tableId: string): Promise<ResolvedAccess> {
    this.calls.push(tableId);
    const base = this.#delegate ? await this.#delegate.effectiveAccess(await withMemberRoles(ctx), tableId) : memberAccess(tableId);
    const g = ctx.actor.userId ? this.#grants.get(keyOf(ctx.actor.userId, tableId)) : undefined;
    return g ? { ...base, ...g, tableId } : base;
  }

  /** In-transaction access (Track R Task 51): the delegate's when there is one, else every column editable (a fake knows no column map). */
  async effectiveAccessIn(tx: Transaction<DB>, actor: Actor, tableId: string): Promise<ResolvedAccess> {
    if (this.#delegate?.effectiveAccessIn) return this.#delegate.effectiveAccessIn(tx, actor, tableId);
    const columns = new Proxy({} as Record<string, AccessLevel>, { get: () => 'edit', getOwnPropertyDescriptor: () => ({ value: 'edit', enumerable: true, configurable: true, writable: true }) });
    return { ...memberAccess(tableId), columns };
  }

  async lockedColumns(ctx: TenantContext, table: TableMeta, row: RowStatuses): Promise<Record<string, 'read' | 'hidden'>> {
    return this.#delegate ? this.#delegate.lockedColumns(ctx, table, row) : {};
  }
}

/**
 * The real `AccessService` reads the actor's roles from `ctx.actor.roles` (TenantGuard fills them: `[role, ...roleKeys]`).
 * A's suites build a bare `TenantContext` with `roles: []`, so this fills them from `workspace_members` the way the
 * guard would. Attributes are filled too, so the fake mirrors the real actor. A context that already carries roles, or a non-user actor, is passed through unchanged.
 */
async function withMemberRoles(ctx: TenantContext): Promise<TenantContext> {
  const a = ctx.actor;
  if (a.kind !== 'user' || !a.userId || a.roles.length > 0) return ctx;
  const [m] = await adminSql<{ role: string; role_keys: string[]; attributes: Record<string, unknown> | null }>(
    `select role, role_keys, attributes from public.workspace_members where workspace_id = $1 and user_id = $2 and status = 'active'`,
    [ctx.workspaceId, a.userId],
  );
  return m ? { ...ctx, actor: { ...a, roles: [m.role, ...m.role_keys], attributes: m.attributes ?? {} } } : ctx;
}

const keyOf = (userId: string, tableId: string): string => `${userId}:${tableId}`;

function memberAccess(tableId: string): ResolvedAccess {
  return { tableId, actions: [...MEMBER_ACTIONS], columns: {}, transitions: {}, startable: [], canManage: false, rowPredicate: {} };
}
