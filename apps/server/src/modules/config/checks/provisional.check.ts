import type { CheckFinding } from '@wb/types';
import type { PlanCheck } from '../plan/checks';
import { finding } from './finding';

const DEV = /^(dev|development)$/i;

/**
 * A catalogue row tagged provisional (SP-REQ-2). A config-data table that has a checkbox column `provisional` marks its rows as not final: a row with it set to
 * `true` is not meant to reach a real environment. When the plan changes the rows of such a table, the rows tagged provisional are reported by row key and count
 * (never a value): they only warn in a dev environment and block anywhere else, where the dev-only accept does not cover them.
 */
export const provisionalCheck: PlanCheck = {
  name: 'provisional',
  async run(i) {
    const out: CheckFinding[] = [];
    const verdict = DEV.test(i.env.name) ? 'warns' : 'blocks';
    for (const c of i.changes) {
      if (c.kind !== 'rows' || c.op === 'remove') continue;
      const bundle = i.desired.tables[c.key];
      const rowKey = bundle?.table.rowKey;
      const tag = bundle?.table.columns.find((x) => x.key === 'provisional');
      if (!bundle || rowKey === undefined || tag?.type !== 'checkbox') continue;
      const keys = (bundle.rows?.rows ?? []).filter((r) => r['provisional'] === true).map((r) => String(r[rowKey]));
      if (keys.length > 0) {
        out.push(finding('provisional', verdict, c.id, 'provisional_rows', `${keys.length} rows of ${c.key} are tagged provisional`, keys.length, keys));
      }
    }
    return out;
  },
};
