import type { CheckFinding } from '@wb/types';
import { stateLockReadProblems } from '../../access/state-lock-reads';
import type { PlanCheck } from '../plan/checks';
import { finding } from './finding';

/**
 * A `hidden` state lock hides the column from members on reads, so a function check or transform that reads the row on a transition leaving that state sees no value
 * for it unless the transition reads as the workflow (spec 2026-11-20-state-lock-hidden-reads, D12). One warning per check or transform of a workflow this plan
 * adds or changes, naming the transition, the check or transform, the columns and the state. It sees the columns the package locks directly; a calculated column
 * over one, the locks of OTHER workflows bound to the same table and the start checks are covered by the publish and lock-update warnings, which read the live table (known
 * gaps of this check). Keys only, never a value.
 */
export const stateLockReadsCheck: PlanCheck = {
  name: 'state_lock_reads',
  async run(i) {
    const out: CheckFinding[] = [];
    for (const c of i.changes) {
      if (c.kind !== 'workflow' || c.op === 'remove') continue;
      const bundle = i.desired.workflows[c.key];
      if (!bundle) continue;
      const hidden = new Map<string, Set<string>>();
      for (const l of bundle.workflow.stateLocks ?? []) {
        if (l.level !== 'hidden') continue;
        hidden.set(l.state, (hidden.get(l.state) ?? new Set<string>()).add(l.column.split('.').pop() as string));
      }
      if (hidden.size === 0) continue;
      const transitions = Object.entries(bundle.transitions).map(([key, t]) => ({ key, fromStateKey: t.fromStateKey ?? null, readAs: t.readAs, checks: t.checks, transforms: t.transforms }));
      for (const p of stateLockReadProblems(transitions, hidden)) out.push(finding('state_lock_reads', 'warns', c.id, p.code, `${c.key}: ${p.message}`));
    }
    return out;
  },
};
