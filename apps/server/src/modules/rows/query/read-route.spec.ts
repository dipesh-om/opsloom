import { runWithRequestContext, type RequestContext } from '../../../common/request-context';
import { keepReplicaEligible } from './read-route';

// [query] keepReplicaEligible only undoes N's "this request wrote" flag for a read-only primary step of a
// replica-eligible read; it never clears a flag that a real write set.
const rcOf = (over: Partial<RequestContext> = {}): RequestContext => ({ requestId: 'r', actor: null, ...over });
/** What N's `withTenant` does to the request context: flag first, LSN only after a committed write. */
const step = (rc: RequestContext, wrote: string | null) => async () => {
  rc.usedWriteTx = true;
  if (wrote) rc.lastCommitLsn = wrote;
  return 'ok';
};

describe('[query] keepReplicaEligible', () => {
  test('a read-only step leaves the request replica-eligible', async () => {
    const rc = rcOf();
    await runWithRequestContext(rc, () => keepReplicaEligible('replica-ok', step(rc, null)));
    expect(rc.usedWriteTx).toBe(false);
  });
  test('without replica-ok the flag stays set (direct callers: L, D)', async () => {
    const rc = rcOf();
    await runWithRequestContext(rc, () => keepReplicaEligible(undefined, step(rc, null)));
    expect(rc.usedWriteTx).toBe(true);
  });
  test('a write earlier in the request keeps the flag set', async () => {
    const rc = rcOf({ usedWriteTx: true, lastCommitLsn: '0/10' });
    await runWithRequestContext(rc, () => keepReplicaEligible('replica-ok', step(rc, null)));
    expect(rc.usedWriteTx).toBe(true);
  });
  test('a step that committed a write (LSN recorded) keeps the flag set', async () => {
    const rc = rcOf();
    await runWithRequestContext(rc, () => keepReplicaEligible('replica-ok', step(rc, '0/20')));
    expect(rc.usedWriteTx).toBe(true);
  });
  test('a concurrent write that committed during the step keeps the flag set', async () => {
    const rc = rcOf();
    await runWithRequestContext(rc, () =>
      Promise.all([keepReplicaEligible('replica-ok', async () => { await new Promise((r) => setTimeout(r, 5)); return step(rc, null)(); }), step(rc, '0/30')()]),
    );
    expect(rc.usedWriteTx).toBe(true);
  });
  test('a failing step is restored too, and the error propagates', async () => {
    const rc = rcOf();
    await expect(runWithRequestContext(rc, () => keepReplicaEligible('replica-ok', async () => { rc.usedWriteTx = true; throw new Error('boom'); }))).rejects.toThrow('boom');
    expect(rc.usedWriteTx).toBe(false);
  });
  test('outside a request it just runs the step', async () => {
    await expect(keepReplicaEligible('replica-ok', async () => 1)).resolves.toBe(1);
  });
});
