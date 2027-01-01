import type { KindApplier } from '../kind-applier';
import { splitKey } from './util';

/** Shared views (`<table>.<view>`): created or updated by key, removed by key. The helpers check the clauses against the table's columns. */
export const viewApplier: KindApplier = {
  kind: 'view',
  // A saved search is a person's own query, never part of a package: the shared helpers do not take one.
  unsupported: (c, { desired }) => {
    if (c.op === 'remove') return undefined;
    const [t, key] = splitKey(c.key);
    return (desired.tables[t]?.views[key]?.search ?? '') !== '' ? 'view_search' : undefined;
  },
  async apply(change, env) {
    const [t, key] = splitKey(change.key);
    const tableId = env.st.tableId(t);
    if (change.op === 'remove') {
      await env.svc.views.removeSharedInTx(env.tx, env.ctx, tableId, key);
      return;
    }
    const v = env.st.desired.tables[t]?.views[key];
    if (!v) return;
    await env.svc.views.upsertSharedInTx(env.tx, env.ctx, tableId, key, { name: v.name, isDefault: v.isDefault, filters: v.filters, sorts: v.sorts, columns: v.columns, groupBy: v.groupBy });
  },
};
