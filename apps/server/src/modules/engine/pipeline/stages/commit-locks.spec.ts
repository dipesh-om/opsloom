import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import type { CommitEffect } from '@wb/types';
import type { PipelineContext } from '../pipeline-context';
import { commitStage, type CommitDeps } from './commit.stage';

// The lock mode of the run rows in the commit of a move (the wb#937 review): the run's own row is read FOR NO KEY UPDATE when no effect
// fires another run, and plainly (no lock clause) when it was just locked together with the fired runs by `lockRuns`, whose single
// ordered statement is the only run-locking path. Never FOR UPDATE: a function check audits into `function_results` on its own
// connection, whose foreign key takes FOR KEY SHARE on the run row, and FOR UPDATE would block it.

const WS = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const TABLE = '0199a0b2-7c1e-7d3a-9f00-0000000000bb';
const RUN = '0199a0b2-7c1e-7d3a-9f00-0000000000dd';
const OTHER_RUN = '0199a0b2-7c1e-7d3a-9f00-0000000000ee';
const TARGET_ROW = '0199a0b2-7c1e-7d3a-9f00-000000000001';
const STOP = new Error('stopped after the locks');

/** A Kysely transaction over a fake driver that records every statement and answers the few the commit issues up to its locks. */
function fakeTx(runsOfTarget: string[]): { tx: never; log: string[] } {
  const log: string[] = [];
  class Conn {
    async executeQuery(q: CompiledQuery) {
      const text = q.sql.trim().replace(/\s+/g, ' ');
      log.push(text);
      if (text.includes('to_char(now()')) return { rows: [{ at: '2026-12-04T00:00:00.000Z' }] };
      if (text.includes('public.workflow_runs r')) return { rows: runsOfTarget.map((id) => ({ id })) };
      if (text.startsWith('select id from')) return { rows: [{ id: TARGET_ROW }] };
      if (text.startsWith('select version from')) return { rows: [{ version: '1' }] };
      if (text.startsWith('select * from "workflow_runs"')) return { rows: [{ id: RUN, status: 'running', lock_version: 1, current_state_id: 's1' }] };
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

const fireEach: CommitEffect = {
  key: 'each',
  kind: 'for_each',
  table: '',
  over: 'transforms.split.lines',
  effect: { key: 'f', kind: 'fire_transition', table: TABLE, transitionKey: 'done', target: { id: '{{item.rowId}}' } },
} as unknown as CommitEffect;

function pipeline(effects: CommitEffect[]): PipelineContext {
  return {
    ctx: { workspaceId: WS, requestId: 'r', actor: { kind: 'system', userId: null, roles: [], attributes: {} } },
    run: { id: RUN, run_no: 1, workflow_id: 'wf', status: 'running', context: {}, depth: 0, correlation_key: null, started_by: null, started_by_roles: [], parent_run_id: null, row_id: null, status_column_id: null },
    version: { workflow: { key: 'wf' } },
    transition: { key: 'go', name: 'Go', to_state_id: 's2', commit_effects: effects },
    trigger: 'automatic',
    table: null,
    values: { columns: {} },
    input: {},
    calls: {},
    fromStateKey: 'a',
    toStateKey: 'b',
    transformOutputs: { split: { lines: [{ rowId: TARGET_ROW }] } },
    seen: { lockVersion: 1, rowVersion: null },
  } as unknown as PipelineContext;
}

/** Runs the commit up to the moment the locks are taken, and answers the statements it issued by then. */
async function lockStatements(effects: CommitEffect[], runsOfTarget: string[]): Promise<string[]> {
  const { tx, log } = fakeTx(runsOfTarget);
  const deps = {
    db: { withTenant: (_c: unknown, f: (t: never) => Promise<unknown>) => f(tx), withWorker: (_w: unknown, _r: unknown, f: (t: never) => Promise<unknown>) => f(tx) },
    rows: { lockRows: async () => undefined },
    catalog: { load: async () => ({ table: { id: TABLE }, schema: 's', physicalName: 't', schemaVersion: 1, columnsByKey: new Map() }) },
  } as unknown as CommitDeps;
  await expect(commitStage(pipeline(effects), deps, { chain: { depth: 0, rootRunId: RUN }, afterLock: () => Promise.reject(STOP) })).rejects.toBe(STOP);
  return log;
}

describe('[engine] the run locks of a commit', () => {
  test('[core] with no effect firing another run, the run is read FOR NO KEY UPDATE, never FOR UPDATE', async () => {
    const log = await lockStatements([], []);
    const own = log.filter((l) => l.startsWith('select * from "workflow_runs"'));
    expect(own).toHaveLength(1);
    expect(own[0]).toMatch(/for no key update$/);
    expect(own[0]).not.toMatch(/for update/i);
    expect(log.some((l) => l.includes('order by "id"'))).toBe(false); // no lockRuns statement
  });

  test('[core] when an effect fires another run, the runs are locked together by one ordered FOR NO KEY UPDATE statement and the own run is then read without a lock clause', async () => {
    const log = await lockStatements([fireEach], [OTHER_RUN]);
    const locking = log.filter((l) => l.includes('workflow_runs') && l.includes('order by "id"'));
    expect(locking).toHaveLength(1);
    expect(locking[0]).toMatch(/for no key update$/);
    expect(locking[0]).not.toMatch(/for update/i);
    // (the plan before it read the fired run plainly too: only what comes after the locking statement is the own run's read)
    const own = log.slice(log.indexOf(locking[0]!) + 1).filter((l) => l.startsWith('select * from "workflow_runs"'));
    expect(own).toHaveLength(1);
    expect(own[0]).not.toMatch(/for (no key )?update/); // already locked above: not locked a second time, so no second lock order
  });

  test('[core] no statement of the commit takes FOR UPDATE on a run row, whichever way it goes', async () => {
    for (const [effects, runs] of [[[], []], [[fireEach], [OTHER_RUN]]] as const) {
      const log = await lockStatements([...effects], [...runs]);
      expect(log.filter((l) => l.includes('workflow_runs') && /for update\b/i.test(l))).toEqual([]);
    }
  });
});
