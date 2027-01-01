import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type QueryResult, type Transaction } from 'kysely';
import type { DB } from '../../../../db/schema.generated';
import type { JobRow } from '../../jobs/engine-jobs.service';
import { ActionFailure } from './on-failure';

jest.mock('../../pipeline/precheck-failure', () => ({ membersWithRoles: jest.fn(async () => ['u1']) }));

const ACTION = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const WS = '33333333-3333-4333-8333-333333333333';

/** A Kysely over a canned connection: the emitter row and the run row, everything else empty. */
function fakeTx(emitter: { on_failure: unknown; enabled: boolean }): Transaction<DB> {
  const conn: DatabaseConnection = {
    async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
      if (/from "emitters"/.test(q.sql)) return { rows: [emitter] as R[] };
      if (/workflow_runs/.test(q.sql)) return { rows: [{ lock_version: 4, root_run_id: null, depth: 0, table_id: null, row_id: null }] as R[] };
      return { rows: [] };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('unused');
    },
  };
  class Drv extends DummyDriver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return conn;
    }
  }
  return new Kysely<DB>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Drv(), createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() },
  }) as unknown as Transaction<DB>;
}

describe('[engine] ActionFailure.apply', () => {
  const job = { workspaceId: WS, runId: RUN, idempotencyKey: 'ev:connector', payload: { actionId: ACTION } } as unknown as JobRow;
  const onFailure = { notify: ['ops'], fireTransition: 'erp_failed' };

  const run = async (enabled: boolean) => {
    const queue = jest.fn(async () => ({ created: true }));
    const create = jest.fn(async () => undefined);
    const failure = new ActionFailure({ queue } as never, { create } as never);
    await failure.apply(fakeTx({ on_failure: onFailure, enabled }), job, 'erp.create_vendor');
    return { queue, create };
  };

  test('an enabled emitter queues the fallback and notifies', async () => {
    const { queue, create } = await run(true);
    expect(queue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'fire_transition', idempotencyKey: 'ev:connector:on_failure', payload: expect.objectContaining({ trigger: 'fallback', key: 'erp_failed', lockVersion: 4 }) }));
    expect(create).toHaveBeenCalledTimes(1);
  });

  test('a disabled emitter queues no fallback but still notifies', async () => {
    const { queue, create } = await run(false);
    expect(queue).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });
});
