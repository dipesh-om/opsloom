import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import type { CommitEffect } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { evaluateEffects, newChain } from './commit-effects';

// The lock mode of the run an effect fires (the wb#937 review): FOR NO KEY UPDATE, never FOR UPDATE. A function check of the fired
// transition audits into `function_results` on its own connection, whose foreign key to `workflow_runs` takes FOR KEY SHARE on the
// run row: FOR UPDATE would block it. The lock is taken before the run's status is read, so a run that is no longer running is
// refused with the lock already held (nothing moves under the read).

const WS = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const TABLE = '0199a0b2-7c1e-7d3a-9f00-0000000000bb';
const TARGET_ROW = '0199a0b2-7c1e-7d3a-9f00-000000000001';
const OTHER_RUN = '0199a0b2-7c1e-7d3a-9f00-0000000000ee';
const META = { table: { id: TABLE }, schema: 's', physicalName: 't', schemaVersion: 1, columnsByKey: new Map() };

/** A Kysely transaction over a fake driver: the fired row exists, one running run of it has the transition, and that run reads back as `runStatus`. */
function fakeTx(runStatus: string): { tx: never; log: string[] } {
  const log: string[] = [];
  class Conn {
    async executeQuery(q: CompiledQuery) {
      const text = q.sql.trim().replace(/\s+/g, ' ');
      log.push(text);
      if (text.includes('public.workflow_runs r')) return { rows: [{ id: OTHER_RUN }] };
      if (text.startsWith('select id from')) return { rows: [{ id: TARGET_ROW }] };
      if (text.startsWith('select version from')) return { rows: [{ version: '1' }] };
      if (text.startsWith('select * from "workflow_runs"')) return { rows: [{ id: OTHER_RUN, run_no: 7, status: runStatus, version_id: 'v', workflow_id: 'wf2', current_state_id: 's' }] };
      return { rows: [] };
    }
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('no streaming');
    }
  }
  class Driver extends DummyDriver {
    override async acquireConnection() {
      return new Conn() as never;
    }
  }
  const db = new Kysely<Record<string, never>>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
  });
  return { tx: db as never, log };
}

const fire = { key: 'f', kind: 'fire_transition', table: TABLE, transitionKey: 'done', target: { id: TARGET_ROW } } as unknown as CommitEffect;
const scope = {
  ws: WS,
  run: { id: 'r1', run_no: 1, workflow_id: 'wf', context: {}, depth: 0 },
  workflowKey: 'orders',
  transition: { key: 'go', name: 'Go' },
  fromKey: 'a',
  toKey: 'b',
  table: null,
  rowId: null,
  row: null,
  input: {},
  calls: {},
  actor: { kind: 'workflow', workflowId: 'wf', userId: null, roles: [], attributes: {} },
  ctx: { workspaceId: WS, requestId: 'r', actor: { kind: 'workflow', workflowId: 'wf', userId: null, roles: [], attributes: {} } },
  now: '2026-12-04T00:00:00.000Z',
} as never;

const run = async (runStatus: string) => {
  const { tx, log } = fakeTx(runStatus);
  const d = { catalog: { load: async () => META } } as never;
  const err = (await evaluateEffects(tx, d, scope, [fire], newChain({ depth: 0, rootRunId: 'r1' }, { workflowId: 'wf', transitionKey: 'go', runId: 'r1' }), []).catch((e: unknown) => e)) as PlatformError;
  return { err, runReads: log.filter((l) => l.startsWith('select * from "workflow_runs"')) };
};

describe('[engine] the run an effect fires is locked FOR NO KEY UPDATE', () => {
  test('[core] the fired run is read with FOR NO KEY UPDATE, and never FOR UPDATE', async () => {
    const { err, runReads } = await run('done');
    expect(err.code).toBe('conflict'); // the run is not running: the fire stops there, which is all this test needs
    expect(runReads).toHaveLength(1);
    expect(runReads[0]).toMatch(/for no key update$/);
    expect(runReads[0]).not.toMatch(/for update/i);
  });

  test('[core] the lock is taken in the same statement that reads the status, so a run that stopped running is refused with the lock held', async () => {
    const { err, runReads } = await run('failed');
    expect(err).toMatchObject({ code: 'conflict', message: expect.stringContaining('the target run is not running') });
    expect(runReads).toHaveLength(1);
    expect(runReads[0]).toMatch(/where "workspace_id" = \$1 and "id" = \$2 for no key update$/);
  });
});
