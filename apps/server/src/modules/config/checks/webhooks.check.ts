import type { Change } from '@wb/config-format';
import type { CheckFinding } from '@wb/types';
import type { PlanCheck } from '../plan/checks';
import { finding } from './finding';

/**
 * A webhook the apply makes new: a workflow's webhook invoker that is new (or was another kind) and an inflow that starts taking a webhook. Its URL is made by the
 * apply and its secret is set by a person afterwards, so the sender must be told: one warning per object, listing the invoker keys (`workflow.invoker`, or the inflow
 * key). Neither the URL nor a secret is ever in a plan (the apply response carries the URL once).
 */
export const webhooksCheck: PlanCheck = {
  name: 'webhooks',
  async run(i) {
    const out: CheckFinding[] = [];
    for (const c of i.changes as Change[]) {
      if (c.op === 'remove') continue;
      const from = c.op === 'rename' && c.fromKey !== undefined ? c.fromKey : c.key;
      if (c.kind === 'workflow') {
        const keys = (i.desired.workflows[c.key]?.workflow.invokers ?? [])
          .filter((inv) => inv.kind === 'webhook' && i.current.workflows[from]?.workflow.invokers?.find((x) => x.key === inv.key)?.kind !== 'webhook')
          .map((inv) => `${c.key}.${inv.key}`);
        if (keys.length > 0) out.push(finding('webhooks', 'warns', c.id, 'webhook_new_url', `${keys.length} webhook invokers get a new URL when this is applied; the sender needs it, and a person sets the secret`, keys.length, keys));
      } else if (c.kind === 'inflow' && i.desired.inflows[c.key]?.sync.trigger === 'webhook' && i.current.inflows[from]?.sync.trigger !== 'webhook') {
        out.push(finding('webhooks', 'warns', c.id, 'webhook_new_url', 'This inflow gets a webhook URL when it is applied; the sender needs it', 1, [c.key]));
      }
    }
    return out;
  },
};
