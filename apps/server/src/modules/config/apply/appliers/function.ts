import type { FunctionBundle } from '@wb/config-format';
import { SaveFunctionVersionRequestSchema, type SaveFunctionVersionRequest } from '@wb/types';
import { sql } from 'kysely';
import { writeAuditEntry } from '../../../workspace/audit.service';
import { PlatformError } from '../../../../common/errors';
import type { KindApplier } from '../kind-applier';
import { asApp } from './util';

/** The request a function bundle makes: the schemas, the code and the tests of the files. `undefined` when the files do not fit it. */
export function functionRequest(b: FunctionBundle | undefined): SaveFunctionVersionRequest | undefined {
  if (!b) return undefined;
  const r = SaveFunctionVersionRequestSchema.safeParse({ inputSchema: b.meta.inputSchema, outputSchema: b.meta.outputSchema, code: b.code, tests: b.tests.tests });
  return r.success ? r.data : undefined;
}

const unmet = (reason: string): PlatformError => new PlatformError('conflict', 'The workspace does not hold what this function change needs', { reason });

/**
 * Functions by key. A function is created if new, then its content is saved into a draft and published with the test report made before the
 * transaction (`precheckContent`; `publishPrecheckedInTx` refuses a report that is not for exactly this content). A removed function is
 * archived (refused while something calls it). The name and description of a function have no update helper: a change of one is refused.
 * Only a changed definition reaches this point, so an apply of unchanged functions publishes no version. A draft somebody else holds is never
 * overwritten (409 `draft_exists`).
 */
export const functionApplier: KindApplier = {
  kind: 'function',
  unsupported(c, { current, desired }) {
    if (c.op === 'remove') return undefined;
    if (c.op === 'rename') return 'function_rename';
    const d = desired.functions[c.key];
    if (!d) return undefined;
    if (!functionRequest(d)) return 'function_definition_invalid';
    const cur = current.functions[c.key];
    if (c.op === 'change' && cur && (cur.meta.name !== d.meta.name || (cur.meta.description ?? null) !== (d.meta.description ?? null))) return 'function_header_change';
    return undefined;
  },
  async apply(change, env) {
    const { st, svc, tx, ctx } = env;
    const key = change.key;
    if (change.op === 'remove') {
      const id = st.ids.functions.get(key);
      if (!id) throw unmet('function_unknown');
      await asApp(env, async () => {
        await svc.functions.archiveInTx(tx, ctx, id);
        // the function service writes no entry of its own for an archive: this one names how it came about (ids only, never the code)
        await writeAuditEntry(tx, ctx, { action: 'config.function.archived', targetType: 'function', targetId: id, data: { via: 'config_apply', ...env.via } });
      });
      st.ids.functions.delete(key);
      return;
    }
    const b = st.desired.functions[key];
    const req = functionRequest(b);
    const report = env.prechecks.get(key);
    // fail closed: a function is published only with the report of its own tests
    if (!b || !req || !report) throw unmet('function_precheck_missing');
    await asApp(env, async () => {
      let id = st.ids.functions.get(key);
      if (!id) {
        const created = await svc.functions.createInTx(tx, ctx, { key, name: b.meta.name, ...(b.meta.description ? { description: b.meta.description } : {}) });
        id = created.id;
        st.ids.functions.set(key, id);
      } else {
        const held = await sql<{ id: string }>`select id from public.function_versions where workspace_id = ${ctx.workspaceId}::uuid and function_id = ${id}::uuid and status = 'draft'`.execute(tx);
        if (held.rows.length > 0) throw new PlatformError('conflict', 'This function has a draft somebody is working on', { reason: 'draft_exists' });
      }
      const draft = await svc.functions.draftInTx(tx, ctx, id);
      await svc.functions.saveInTx(tx, ctx, draft.id, req);
      const published = await svc.functions.publishPrecheckedInTx(tx, ctx, draft.id, report);
      st.pins.functions.set(key, published.id);
    });
  },
};
