import type { FormFile } from '@wb/config-format';
import { PlatformError } from '../../../../common/errors';
import { SaveFormRequestSchema } from '../../../forms/forms.service';
import type { KindApplier } from '../kind-applier';
import { asApp } from './util';

/** The stored definition of a form file: the file holds the settings, sections and actions; the schema version is the platform's. */
const definitionOf = (f: FormFile): unknown => ({ schema_version: 3, settings: f.settings, sections: f.sections, actions: f.actions });

const unmet = (reason: string): PlatformError => new PlatformError('conflict', 'The workspace does not hold what this form change needs', { reason });

/**
 * Forms by key. A new form is created, filled and published (`createInTx`, `saveInTx`, `publishInTx`). A changed definition is published as a
 * new version with `publishReplacementInTx` (the previous version is archived, the form's draft, if somebody has one, is left alone). A removed
 * form is archived. The name, description and table of a form have no update helper, so a change of one is refused (`form_header_change`).
 * The pin of the version published here goes to `st.pins.forms` for the workflows of the pass.
 */
export const formApplier: KindApplier = {
  kind: 'form',
  unsupported(c, { current, desired }) {
    if (c.op === 'remove') return undefined;
    if (c.op === 'rename') return 'form_rename';
    const d = desired.forms[c.key];
    if (!d) return undefined;
    if (!SaveFormRequestSchema.safeParse({ definition: definitionOf(d) }).success) return 'form_definition_invalid';
    const cur = current.forms[c.key];
    if (c.op === 'change' && cur && (cur.name !== d.name || (cur.description ?? null) !== (d.description ?? null) || (cur.table ?? null) !== (d.table ?? null))) return 'form_header_change';
    return undefined;
  },
  async apply(change, env) {
    const { st, svc, tx, ctx } = env;
    const key = change.key;
    if (change.op === 'remove') {
      const id = st.ids.forms.get(key);
      if (!id) throw unmet('form_unknown');
      await asApp(env, () => svc.forms.archiveInTx(tx, ctx, id, { refuseInUse: true }));
      st.ids.forms.delete(key);
      return;
    }
    const f = st.desired.forms[key];
    if (!f) return;
    const parsed = SaveFormRequestSchema.parse({ definition: definitionOf(f) });
    if (change.op === 'add') {
      await asApp(env, async () => {
        const created = await svc.forms.createInTx(tx, ctx, { key, name: f.name, ...(f.description ? { description: f.description } : {}), ...(f.table ? { tableId: st.tableId(f.table) } : {}) });
        st.ids.forms.set(key, created.id);
        const draftId = created.draftVersionId;
        if (!draftId) throw unmet('form_no_draft');
        await svc.forms.saveInTx(tx, ctx, draftId, parsed);
        await svc.forms.publishInTx(tx, ctx, draftId);
        st.pins.forms.set(key, draftId);
      });
      return;
    }
    const id = st.ids.forms.get(key);
    if (!id) throw unmet('form_unknown');
    const versionId = await asApp(env, () => svc.forms.publishReplacementInTx(tx, ctx, id, parsed.definition));
    st.pins.forms.set(key, versionId);
  },
};
