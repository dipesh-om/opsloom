import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { PaymentLedger } from './payment-ledger';

// PAY-GAP-7 (5): one provider payment is posted once, to one request. The entry key is `pay:{connector}:{payment id}` whatever the
// event id, so a second event for the same payment converges; a payment id already posted for ANOTHER request is a conflict, not a
// replay (otherwise a second request could be marked paid with no money of its own). Fictional ids only.

const CFG = { clearingAccount: 'pg_clearing', revenueAccount: 'pg_revenue', bucket: 'settle' };

function build(existing: { requestId: unknown; total: string } | null) {
  const posted: { idempotencyKey: string }[] = [];
  const conn = {
    async executeQuery(q: { sql: string }) {
      if (q.sql.includes('ledger_lines')) return { rows: [{ total: existing?.total ?? '0' }], numAffectedRows: 0n };
      if (q.sql.includes('ledger_entries')) return { rows: existing ? [{ id: 'e1', source: { requestId: existing.requestId } }] : [], numAffectedRows: 0n };
      return { rows: [], numAffectedRows: 0n };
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
  const ledger = new PaymentLedger({ post: async (_t: unknown, _c: unknown, e: { idempotencyKey: string }) => (posted.push(e), { replayed: false }) } as never);
  const post = (requestId: string) => ledger.postCaptures(tx as never, { ws: 'w', connectorId: 'c1', provider: 'cashfree', requestId, cfg: CFG, payments: [{ id: '5001', amountMinor: 12_345 }], paidMinor: 12_345 });
  return { post, posted };
}

describe('[integrations] a payment posts once, to one request (PAY-GAP-7)', () => {
  test('a payment not yet in the ledger is posted under its deterministic key', async () => {
    const t = build(null);
    await expect(t.post('r1')).resolves.toBe(1);
    expect(t.posted.map((e) => e.idempotencyKey)).toEqual(['pay:c1:5001']);
  });

  test('the same payment of the same request again posts nothing (a second event id converges)', async () => {
    const t = build({ requestId: 'r1', total: '12345' });
    await expect(t.post('r1')).resolves.toBe(0);
    expect(t.posted).toEqual([]);
  });

  test('the same payment id already posted for ANOTHER request is refused and posts nothing', async () => {
    const t = build({ requestId: 'r-other', total: '12345' });
    await expect(t.post('r1')).rejects.toThrow(/another request/);
    expect(t.posted).toEqual([]);
  });

  test('an existing entry that does not say which request it is for is refused (fail closed)', async () => {
    const t = build({ requestId: undefined, total: '12345' });
    await expect(t.post('r1')).rejects.toThrow(/another request/);
  });

  test('the same payment id reported with another amount is still a conflict', async () => {
    const t = build({ requestId: 'r1', total: '999' });
    await expect(t.post('r1')).rejects.toThrow(/different amount/);
  });
});
