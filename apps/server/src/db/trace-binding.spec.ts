import type { Transaction } from 'kysely';
import type { DB } from './schema.generated';
import { bindTrace, stampTrace, traceFromMessage, traceOf } from './trace-binding';

const tx = () => ({}) as Transaction<DB>;
const TRACE = { traceId: '0190cccc-0000-7000-8000-000000000001', causedBy: { kind: 'run', id: 'r1' } };

describe('[engine] trace binding', () => {
  it('reads back what was bound to that transaction only', () => {
    const a = tx();
    const b = tx();
    bindTrace(a, TRACE);
    expect(traceOf(a)).toEqual(TRACE);
    expect(traceOf(b)).toBeNull();
  });

  it('stamps the bound trace into a message that has none', () => {
    const a = tx();
    bindTrace(a, TRACE);
    expect(stampTrace(a, { kind: 'k' } as never)).toMatchObject({ traceId: TRACE.traceId, causedBy: TRACE.causedBy });
  });

  it('keeps the trace a message already carries (a resend or a replay does not take the sender\'s)', () => {
    const a = tx();
    bindTrace(a, TRACE);
    const msg = { traceId: 'other', causedBy: null };
    expect(stampTrace(a, msg)).toBe(msg);
  });

  it('leaves a message alone when the transaction has no trace', () => {
    const msg = { kind: 'k' } as never;
    expect(stampTrace(tx(), msg)).toBe(msg);
  });

  it('rebuilds a context from an envelope, and none from a message without one', () => {
    expect(traceFromMessage({ traceId: 't', causedBy: { kind: 'job', id: 'j' } })).toEqual({ traceId: 't', causedBy: { kind: 'job', id: 'j' } });
    expect(traceFromMessage({ traceId: 't' })).toEqual({ traceId: 't', causedBy: null });
    expect(traceFromMessage({})).toBeUndefined();
  });
});
