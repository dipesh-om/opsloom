import type { AttributeFile } from '@wb/config-format';
import type { UpsertAttributeRequest } from '@wb/types';
import type { ApplyEnv, KindApplier } from '../kind-applier';
import { asApp } from './util';

async function upsert(a: AttributeFile, env: ApplyEnv): Promise<void> {
  const source = a.source === null ? null : { table: env.st.tableId(a.source.table), labelColumn: a.source.labelColumn };
  const body = { label: a.label, type: a.type, options: a.options, source, position: a.position } as UpsertAttributeRequest;
  env.st.addPost((await asApp(env, () => env.svc.attributes.upsertInTx(env.tx, env.ctx, a.key, body))).post);
}

/**
 * Attributes. One whose options come from a table names that table by key; the table may be one this apply creates (tables rank after
 * attributes), so such an attribute is written after the live changes unless its table is there already. A removal goes through `removeInTx` (refused while a scope or a form still reads it).
 */
export const attributeApplier: KindApplier = {
  kind: 'attribute',
  async apply(change, env) {
    if (change.op === 'remove') {
      env.st.addPost((await asApp(env, () => env.svc.attributes.removeInTx(env.tx, env.ctx, change.key))).post);
      return;
    }
    const a = env.st.desired.attributes.find((x) => x.key === change.key);
    if (!a) return;
    if (a.source === null || env.st.ids.tables.has(a.source.table)) await upsert(a, env);
    else env.st.defer(() => upsert(a, env));
  },
};
