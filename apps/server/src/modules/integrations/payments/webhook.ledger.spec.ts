import { createHmac } from 'node:crypto';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { PaymentWebhookService } from './webhook.service';

// PAY-GAP-2: a Cashfree paid webhook of a connector that posts to the ledger is verified with the provider's lookup (`fetch_order`),
// and ITS payments, not the body, are what the applier is asked to post. The service runs for real against a recording driver that
// answers by table; the provider lookup and the applier are fakes that record what they were asked.

const SECRET = 'cf_secret_example';
const REF = `wb_${'a1'.repeat(16)}`;
const CFG = { clearingAccount: 'pg_clearing', revenueAccount: 'pg_revenue', bucket: 'settle' };
const REQUEST = { id: 'req1', status: 'created', amount_minor: '12345', amount_paid_minor: '0', allow_partial: false, terminal_id: 'tid', table_id: null, row_id: null, run_id: null };

function build(opts: { config: unknown; lookup: () => Promise<unknown> }) {
  const answer = (sql: string): Record<string, unknown>[] => {
    if (sql.includes('"workspaces"') || sql.includes('public.workspaces')) return [{ status: 'active' }];
    if (sql.includes('insert into "payment_events"')) return [{ id: '1' }];
    if (sql.includes('payment_connectors')) return [{ config: opts.config, key: 'cf_key' }];
    if (sql.includes('payment_terminals')) return [{ cf_terminal_id: 'cft1', phone: '9000000019' }];
    if (sql.includes('payment_requests')) return [REQUEST];
    return [];
  };
  const conn = {
    async executeQuery(q: { sql: string }) {
      return { rows: answer(q.sql), numAffectedRows: 1n };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncGenerator<never> {
      throw new Error('no streams');
    },
  };
  const kysely = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new (class extends DummyDriver { override async acquireConnection() { return conn as never; } })(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  const executed: { operation: string }[] = [];
  const applied: { capture?: { payments: unknown[] }; status: string }[] = [];
  const db = {
    withQueue: async () => ({ workspace_id: 'ws', provider: 'cashfree', environment: 'sandbox' }),
    withWorker: (_w: string, _r: string, fn: (tx: unknown) => unknown) => kysely.transaction().execute((tx) => fn(tx) as Promise<unknown>),
  };
  const svc = new PaymentWebhookService(
    db as never,
    { clientSecrets: async () => [SECRET] } as never,
    { failed: () => null } as never,
    {} as never,
    { apply: async (_tx: unknown, p: { capture?: { payments: unknown[] }; status: string }) => (applied.push(p), 'applied') } as never,
    {} as never,
    { execute: async (_c: unknown, call: { operation: string }) => (executed.push(call), opts.lookup()) } as never,
    { PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: 600 } as never,
    {} as never,
  );
  return { svc, executed, applied };
}

function delivery() {
  const body = {
    type: 'PAYMENT_SUCCESS_WEBHOOK',
    data: {
      order: { order_id: REF, order_amount: 123.45, order_currency: 'INR' },
      payment: { cf_payment_id: '5001', payment_status: 'SUCCESS', payment_amount: 123.45, payment_currency: 'INR' },
      terminal_details: { cf_terminal_id: 'cft1' },
    },
  };
  const rawBody = Buffer.from(JSON.stringify(body));
  const ts = String(Date.now());
  const sig = createHmac('sha256', SECRET).update(ts, 'utf8').update(rawBody).digest('base64');
  return { connectorId: '0198f3a2-0000-7000-8000-000000000003', rawBody, headers: { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts }, ip: '203.0.113.7', requestId: 'r1' };
}

const paid = { ok: true, output: { found: true, status: 'paid', amountPaidMinor: 12_345, providerId: '99', payments: [{ id: '5001', amountMinor: 12_345 }] } };

describe('[integrations] cashfree webhook and the ledger (PAY-GAP-2)', () => {
  test('a paid event of a ledger connector asks the provider (fetch_order) and posts ITS payments', async () => {
    const t = build({ config: { ledger: CFG }, lookup: async () => paid });
    await expect(t.svc.receive(delivery())).resolves.toBe('applied');
    expect(t.executed.map((e) => e.operation)).toEqual(['cf_key.fetch_order']);
    expect(t.applied).toHaveLength(1);
    expect(t.applied[0]!.capture?.payments).toEqual([{ id: '5001', amountMinor: 12_345 }]);
  });

  test('a lookup that cannot answer leaves the event pending: nothing is applied from the body', async () => {
    const t = build({ config: { ledger: CFG }, lookup: async () => { throw new Error('provider down'); } });
    await expect(t.svc.receive(delivery())).resolves.toBe('pending');
    expect(t.applied).toHaveLength(0);
  });

  test('a connector without ledger accounts behaves as before: no lookup, the event applies with no capture', async () => {
    const t = build({ config: { keyId: 'k' }, lookup: async () => paid });
    await expect(t.svc.receive(delivery())).resolves.toBe('applied');
    expect(t.executed).toEqual([]);
    expect(t.applied[0]!.capture).toBeUndefined();
  });
});
