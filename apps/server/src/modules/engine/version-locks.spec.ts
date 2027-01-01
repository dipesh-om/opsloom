// LIM-UNPUBLISH-T3: the retry of the shared version-lock helper, against a scripted driver that records every statement (the real lock waits
// are in test/integration/lim_unpublish_locks.int-spec.ts). Fictional data only.
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import { lockWorkflowVersions } from './version-locks';

/** `drafts[i]` answers the i-th re-read of the drafts (the statement that ends in `status = 'draft'`); the lock statement of a version answers one non-draft row. */
function scripted(drafts: string[][]): { db: Kysely<never>; log: string[]; advisory: unknown[] } {
  const log: string[] = [];
  const advisory: unknown[] = [];
  let reads = 0;
  const conn: DatabaseConnection = {
    async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
      const text = q.sql.replace(/\s+/g, ' ').trim();
      log.push(text);
      if (/pg_advisory_xact_lock/.test(text)) advisory.push(q.parameters[0]);
      if (/ and status = 'draft'$/.test(text)) return { rows: (drafts[reads++] ?? []).map((id) => ({ id })) as R[] };
      if (/from public\.workflow_versions/.test(text)) return { rows: [{ id: 'v-prev', draft: false }] as R[] };
      return { rows: [] };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not used');
    },
  };
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => void log.push('begin'),
    commitTransaction: async () => void log.push('commit'),
    rollbackTransaction: async () => void log.push('rollback'),
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };
  const db = new Kysely<never>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver, createIntrospector: (k) => new PostgresIntrospector(k), createQueryCompiler: () => new PostgresQueryCompiler() } });
  return { db, log, advisory };
}
const run = (db: Kysely<never>, mode: 'write' | 'share' = 'write') => db.transaction().execute((tx) => lockWorkflowVersions(tx as never, 'ws-1', ['wf-b', 'wf-a', 'wf-a'], mode));

describe('[engine] version lock helper', () => {
  test('[engine] nothing to lock: no statement', async () => {
    const s = scripted([]);
    expect(await s.db.transaction().execute((tx) => lockWorkflowVersions(tx as never, 'ws-1', [], 'write'))).toEqual({ attempts: 0 });
    expect(s.log).toEqual(['begin', 'commit']);
  });

  test('[engine] one attempt when no draft appeared: versions (no key update), then the workflows rows, then a re-read of the drafts', async () => {
    const s = scripted([[]]);
    expect(await run(s.db)).toEqual({ attempts: 1 });
    // the workflows' advisory locks come first, ascending id, each once (re-entrant, so a repeated id is harmless but not asked twice)
    expect(s.advisory).toEqual(['wf:wf-a', 'wf:wf-b']);
    expect(s.log.slice(1, 3).every((l) => /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)$/.test(l))).toBe(true);
    const stmts = s.log.slice(3, -1);
    expect(stmts[0]).toBe('savepoint wb_version_locks');
    expect(stmts[1]).toMatch(/order by workflow_id, \(status = 'draft'\) desc, id for no key update$/);
    expect(stmts[2]).toMatch(/from public\.workflows .* order by id for update$/);
    expect(stmts[4]).toBe('release savepoint wb_version_locks');
  });

  test('[engine] share mode (a rename dry run) takes for share on versions and workflows', async () => {
    const s = scripted([[]]);
    await run(s.db, 'share');
    expect(s.log.filter((l) => /for share$/.test(l))).toHaveLength(2);
    expect(s.log.some((l) => /for (update|no key update)$/.test(l))).toBe(false);
  });

  test('[engine] a draft that appeared while waiting rolls back to the savepoint and goes again; the second pass holds it', async () => {
    const s = scripted([['d-new'], []]);
    expect(await run(s.db)).toEqual({ attempts: 2 });
    expect(s.log.filter((l) => l === 'rollback to savepoint wb_version_locks')).toHaveLength(1);
    expect(s.log.filter((l) => l === 'savepoint wb_version_locks')).toHaveLength(2);
    expect(s.advisory).toHaveLength(2); // taken once, before the first attempt: a retry does not take them again
  });

  test('[engine] three misses end in 409 conflict {reason: lock_contention} with every attempt rolled back', async () => {
    const s = scripted([['d1'], ['d2'], ['d3']]);
    await expect(run(s.db)).rejects.toMatchObject({ code: 'conflict', details: { reason: 'lock_contention' } });
    expect(s.log.filter((l) => l === 'rollback to savepoint wb_version_locks')).toHaveLength(3);
    expect(s.log.filter((l) => l === 'release savepoint wb_version_locks')).toHaveLength(3);
  });
});

