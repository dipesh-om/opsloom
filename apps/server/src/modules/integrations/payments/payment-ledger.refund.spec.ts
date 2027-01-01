import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { PaymentLedger } from './payment-ledger';

// PAY-GAP-7 (2): a provider refund of a captured payment is posted through the existing refund machinery (kind `refund`, key
// `refund:{connector}:{refund id}`), idempotent, in minor units, and never beyond what the payment captured. Fictional data; the ledger
// rows are answered by a recording driver, the poster is a fake that records what it was asked.

const CTX = { workspaceId: 'w', requestId: 'refund:test', actor: { kind: 'system', userId: null, roles: [], attributes: {} } } as never;
const CAPTURED = 12_345;

function build(o: { payRequest?: string | null; refunded?: string; refundEntry?: string | null } = {}) {
  const posted: { kind?: string; idempotencyKey: string; lines: { account: string; bucket: string; amountMinor: string }[]; internal?: unknown }[] = [];
  const answer = (sql: string, params: readonly unknown[]): Record<string, unknown>[] => {
    const has = (s: string) => params.some((x) => x === s);
    if (sql.includes('refund_failed')) return [{ refunded: o.refunded ?? '0' }]; // net refunded so far
    if (sql.includes('ledger_lines')) {
      if (sql.includes('join ledger_accounts')) return [{ account: 'pg_revenue', bucket: 'settle', amount: String(CAPTURED) }, { account: 'pg_clearing', bucket: 'settle', amount: String(-CAPTURED) }];
      return [{ total: o.refundEntry ?? '0' }];
    }
    if (sql.includes('ledger_entries') && has('refund:c1:8001')) return o.refundEntry ? [{ id: 'er1' }] : [];
    if (sql.includes('ledger_entries') && has('pay:c1:5001')) return o.payRequest === null ? [] : [{ id: 'ep1', source: { requestId: o.payRequest ?? 'r1' } }];
    return [];
  };
  const conn = {
    async executeQuery(q: { sql: string; parameters: readonly unknown[] }) {
      return { rows: answer(q.sql, q.parameters), numAffectedRows: 0n };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncGenerator<never> {
      throw new Error('no streams');
    },
  };
  const tx = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new (class extends DummyDriver { override async acquireConnection() { return conn as never; } })(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  const ledger = new PaymentLedger({ post: async (_t: unknown, _c: unknown, e: (typeof posted)[number]) => (posted.push(e), { replayed: false }) } as never);
  const refund = (amountMinor: number) => ledger.refundCaptured(tx as never, CTX, { connectorId: 'c1', provider: 'cashfree', requestId: 'r1', paymentId: '5001', refundId: '8001', amountMinor });
  return { refund, posted };
}

describe('[integrations] a provider refund reverses the captured payment in the ledger (PAY-GAP-7)', () => {
  test('a partial refund moves its amount (paise) from revenue back to clearing, in the payment bucket, as a refund entry', async () => {
    const t = build();
    await expect(t.refund(5000)).resolves.toEqual({ replayed: false });
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toMatchObject({
      kind: 'refund',
      idempotencyKey: 'refund:c1:8001',
      internal: { refund: true },
      lines: [
        { account: 'pg_revenue', bucket: 'settle', amountMinor: '-5000' },
        { account: 'pg_clearing', bucket: 'settle', amountMinor: '5000' },
      ],
    });
  });

  test('refunds add up to the capture but never beyond it', async () => {
    const edge = build({ refunded: '5000' });
    await expect(edge.refund(CAPTURED - 5000)).resolves.toEqual({ replayed: false });
    const over = build({ refunded: '5000' });
    await expect(over.refund(CAPTURED - 5000 + 1)).rejects.toThrow(/exceed/);
    expect(over.posted).toEqual([]);
    const whole = build();
    await expect(whole.refund(CAPTURED + 1)).rejects.toThrow(/exceed/);
  });

  test('a refund already in the ledger is a replay: nothing is posted again, whatever the cap says now', async () => {
    const t = build({ refundEntry: '5000', refunded: String(CAPTURED) });
    await expect(t.refund(5000)).resolves.toEqual({ replayed: true });
    expect(t.posted).toEqual([]);
  });

  test('the same refund id reported with another amount is a conflict, not a replay', async () => {
    const t = build({ refundEntry: '5000' });
    await expect(t.refund(6000)).rejects.toThrow(/different amount/);
    expect(t.posted).toEqual([]);
  });

  test('a payment that is not in the ledger, or belongs to another request, is not refunded', async () => {
    // the capture may simply not be posted YET (its own webhook is pending for reconcile): transient, so the provider redelivers
    await expect(build({ payRequest: null }).refund(100)).rejects.toMatchObject({ code: 'queue_backpressure' });
    const other = build({ payRequest: 'r-other' });
    await expect(other.refund(100)).rejects.toThrow(/another request/);
    expect(other.posted).toEqual([]);
  });
});
