import type { RoleFile } from '@wb/config-format';
import type { KindApplier } from '../kind-applier';
import { asApp, same } from './util';

type Access = NonNullable<RoleFile['moduleAccess']>[number];

/**
 * Roles: the name, description, permissions and member scope (SP-CB-05; a scope that fails the role rules fails the apply) through `RolesService.upsertInTx` (every rule of the role route runs, among them the
 * anti-escalation ones against the calling admin), then the role's module grants, one per module that differs (an empty grant deletes).
 * A rename of a role is not applied by this slice.
 */
export const roleApplier: KindApplier = {
  kind: 'role',
  unsupported: (c) => (c.op === 'rename' ? 'role_rename' : undefined),
  async apply(change, env) {
    const key = change.key;
    if (change.op === 'remove') {
      env.st.addPost((await asApp(env, () => env.svc.roles.removeInTx(env.tx, env.ctx, key))).post);
      return;
    }
    const des = env.st.desired.roles[key];
    if (!des) return;
    const cur = env.st.current.roles[key];
    const metaChanged = !cur || cur.name !== des.name || (cur.description ?? null) !== (des.description ?? null) || !same(cur.permissions, des.permissions);
    const scopeChanged = (cur?.memberScope ?? null) !== (des.memberScope ?? null);
    const body = { name: des.name, description: des.description ?? null, permissions: [...des.permissions] };
    // A scope names a member attribute the same package may add, and that exists only after the live pass: setting one is deferred (as a
    // module grant is); clearing one needs no attribute and goes with the first write. A scope that fails the role rules fails the apply.
    if (metaChanged || (scopeChanged && des.memberScope == null)) {
      env.st.addPost((await asApp(env, () => env.svc.roles.upsertInTx(env.tx, env.ctx, key, des.memberScope == null ? { ...body, memberScope: null } : body))).post);
    }
    if (scopeChanged && des.memberScope != null) {
      const memberScope = des.memberScope;
      env.st.defer(async () => {
        env.st.addPost((await asApp(env, () => env.svc.roles.upsertInTx(env.tx, env.ctx, key, { ...body, memberScope }))).post);
      });
    }
    const want = new Map<string, Access>((des.moduleAccess ?? []).map((a) => [a.module, a]));
    const have = new Map<string, Access>((cur?.moduleAccess ?? []).map((a) => [a.module, a]));
    // Deferred: a scope may name an attribute, a module or a table the same package adds, and those exist only after the live pass.
    const put = (module: string, actions: Access['actions'], scopes: Access['scopes']): void =>
      env.st.defer(async () => {
        const id = env.st.moduleId(module);
        env.st.addPost((await asApp(env, () => env.svc.grants.putModuleGrantInTx(env.tx, env.ctx, id, key, { actions, scopes: scopes ?? {} }))).post);
      });
    for (const [module, a] of want) if (!same(have.get(module), a)) put(module, a.actions, a.scopes);
    for (const module of have.keys()) if (!want.has(module) && env.st.ids.modules.has(module)) put(module, [], {});
  },
};
