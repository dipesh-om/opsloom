import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { PaymentInstallService } from './install.service';

// PAY-GAP-2: which connectors may be given ledger accounts. A recording driver answers every statement with one row that says yes
// to the permission checks and names the connector's provider, so the real service code runs against no database.
const rowFor = (provider: string) => ({ ok: true, provider, environment: 'sandbox', id: '1' });
function service(provider: string) {
  const log: string[] = [];
  const conn = {
    async executeQuery(q: { sql: string }) {
      log.push(q.sql);
      return { rows: [rowFor(provider)], numAffectedRows: 1n };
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
  const validated: unknown[] = [];
  const audited: unknown[] = [];
  const db = { withTenant: (_c: unknown, fn: (tx: unknown) => unknown) => kysely.transaction().execute((tx) => fn(tx) as Promise<unknown>) };
  const ledger = { validate: async (_tx: unknown, _ws: string, cfg: unknown) => void validated.push(cfg) };
  const audit = { write: async (_tx: unknown, _ctx: unknown, e: unknown) => void audited.push(e) };
  const svc = new PaymentInstallService(db as never, {} as never, {} as never, {} as never, audit as never, ledger as never, {} as never);
  return { svc, log, validated, audited };
}
const CTX = { workspaceId: '0198f3a2-0000-7000-8000-000000000001', requestId: 'r', actor: { kind: 'user', userId: 'u', roles: [], attributes: {} } } as never;
const ID = '0198f3a2-0000-7000-8000-000000000002';
const CFG = { clearingAccount: 'pg_clearing', revenueAccount: 'pg_revenue', bucket: 'settle' };

describe('[integrations] setLedger by provider (PAY-GAP-2)', () => {
  test.each(['razorpay', 'cashfree'])('a %s connector may post to the ledger: the accounts are validated and stored', async (provider) => {
    const s = service(provider);
    await expect(s.svc.setLedger(CTX, ID, CFG)).resolves.toEqual(CFG);
    expect(s.validated).toEqual([CFG]);
    expect(s.audited).toHaveLength(1);
    expect(s.log.some((q) => q.includes('jsonb_set'))).toBe(true);
  });

  test('a provider this platform does not know is refused as invalid_config, before anything is validated or written', async () => {
    const s = service('stripe');
    await expect(s.svc.setLedger(CTX, ID, CFG)).rejects.toMatchObject({ code: 'invalid_config' });
    expect(s.validated).toEqual([]);
    expect(s.log.some((q) => q.includes('jsonb_set'))).toBe(false);
  });

  test('clearing the ledger works for any provider', async () => {
    await expect(service('cashfree').svc.setLedger(CTX, ID, null)).resolves.toBeNull();
  });
});
