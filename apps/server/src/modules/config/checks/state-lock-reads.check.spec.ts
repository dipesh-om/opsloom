import type { CheckInput } from '../plan/checks';
import { stateLockReadsCheck } from './state-lock-reads.check';

const fn = { functionId: 'f', versionId: null, bindings: [{ name: 'r', kind: 'row' }] };
const input = (readAs: string, level = 'hidden') =>
  ({
    changes: [{ kind: 'workflow', op: 'add', key: 'po', id: 'workflow:po' }],
    desired: {
      workflows: {
        po: {
          workflow: { stateLocks: [{ state: 'review', column: 'orders.price', level }] },
          transitions: { approve: { fromStateKey: 'review', readAs, checks: [{ key: 'margin', label: '', message: '', severity: 'block', function: fn }], transforms: [] } },
        },
      },
    },
  }) as unknown as CheckInput;

describe('[access] stateLockReadsCheck', () => {
  it('warns, naming the workflow, transition, check, column and state', async () => {
    const out = await stateLockReadsCheck.run(input('actor'));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ check: 'state_lock_reads', verdict: 'warns', objectId: 'workflow:po', code: 'state_lock_hides_read' });
    expect(out[0]!.message).toContain("po: The check 'margin' on transition 'approve'");
    expect(out[0]!.message).toContain('price');
    expect(out[0]!.message).toContain("'review'");
  });
  it('is silent with read_as: workflow and for a read lock', async () => {
    expect(await stateLockReadsCheck.run(input('workflow'))).toEqual([]);
    expect(await stateLockReadsCheck.run(input('actor', 'read'))).toEqual([]);
  });
});
