import type { ColumnAccessInput } from '@wb/types';
import type { KindApplier } from '../kind-applier';
import { asApp, same } from './util';

const noScopes = (s: Record<string, unknown> | undefined): Record<string, unknown> => s ?? {};

/**
 * A table's grants (per role) and column levels. Only the roles whose grant differs are written (a grant with no actions is stored as an explicit empty grant, which turns the module default off for that role; a role the package no longer lists is deleted), and the
 * column levels go in one call (a level the package no longer lists is cleared with `level: null`). The roles are checked by the service helpers
 * (`unknown_role`, rule 7, scopes that compile). The levels of a status column this apply makes are written after the workflows. A table the apply creates has no access yet; a removed `tableAccess` clears the table's.
 */
export const tableAccessApplier: KindApplier = {
  kind: 'tableAccess',
  async apply(change, env) {
    const t = change.key;
    const tableId = env.st.tableId(t);
    const des = change.op === 'remove' ? { grants: [], columns: [] } : (env.st.desired.tables[t]?.access ?? { grants: [], columns: [] });
    const cur = env.st.current.tables[t]?.access ?? { grants: [], columns: [] };
    const curBy = new Map(cur.grants.map((g) => [g.role, g]));
    const desBy = new Map(des.grants.map((g) => [g.role, g]));

    for (const [role, g] of desBy) {
      const before = curBy.get(role);
      if (before && same(before.actions, g.actions) && same(noScopes(before.scopes), noScopes(g.scopes))) continue;
      const r = await asApp(env, () => env.svc.grants.putTableGrantInTx(env.tx, env.ctx, tableId, role, { actions: g.actions, scopes: g.scopes ?? {} }));
      env.st.addPost(r.post);
    }
    for (const role of curBy.keys()) {
      if (desBy.has(role)) continue;
      const r = await asApp(env, () => env.svc.grants.deleteTableGrantInTx(env.tx, env.ctx, tableId, role));
      env.st.addPost(r.post);
    }

    const level = (list: typeof des.columns) => new Map(list.map((c) => [`${c.column}\u0000${c.role}`, c]));
    const curCols = level(cur.columns);
    const desCols = level(des.columns);
    const input: ColumnAccessInput[] = [];
    const late: typeof des.columns = [];
    for (const [k, c] of desCols) {
      if (curCols.get(k)?.level === c.level) continue;
      const id = env.st.ids.columns.get(`${t}.${c.column}`);
      if (id !== undefined) input.push({ columnId: id, roleKey: c.role, level: c.level });
      else late.push(c);
    }
    for (const [k, c] of curCols) {
      if (desCols.has(k)) continue;
      // a column that is gone from the package has no column access left to clear (its delete took it)
      const id = env.st.ids.columns.get(`${t}.${c.column}`);
      if (id !== undefined) input.push({ columnId: id, roleKey: c.role, level: null });
    }
    const put = async (levels: ColumnAccessInput[]): Promise<void> => env.st.addPost((await asApp(env, () => env.svc.grants.putColumnAccessInTx(env.tx, env.ctx, tableId, levels))).post);
    if (input.length > 0) await put(input);
    // a new status column is made by the binding of its workflow, later in the pass: its levels wait for it (a column nothing makes is still `unknown_reference`)
    if (late.length > 0) env.st.defer(() => put(late.map((c) => ({ columnId: env.st.columnId(t, c.column), roleKey: c.role, level: c.level }))));
  },
};
