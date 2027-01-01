import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { initControl, memoryControl, pgControl, type Control, type Db } from './control.ts';

// Test support: the same control behaviour is checked on the in-memory store (always) and on the SQL store against a real Postgres
// (when MIGKIT_PG_URL names a throwaway database on this machine: every case creates its own schema and drops it).

export type Made = {
  control: Control;
  done: () => Promise<void>;
  reinit?: () => Promise<void>;
  /** a second connection to the same schema (Postgres only) */
  second?: () => Promise<Control>;
  /** the schema name, for tests that open their own connection and hold locks (Postgres only) */
  raw?: { schema: string };
  /** how many statements the main control has sent (Postgres only) */
  statements?: () => string[];
  /**
   * Lets `seconds` pass between a step's first checkpoint write and its latest one. Memory moves its clock on; Postgres moves
   * the step's first-write time back. Call it after the step's last checkpoint.
   */
  elapse: (runId: string, stepId: string, seconds: number) => Promise<void>;
  /** writes a stored row hash as it is, past the control's checks: a row an earlier kit version stored (a legacy 32-hex md5) */
  seedRowHash: (stepId: string, legacyId: string, stored: string) => Promise<void>;
};
export type Case = { name: string; make: () => Promise<Made> };

export const pgUrl = process.env.MIGKIT_PG_URL;
export const cases: Case[] = [
  {
    name: 'memory',
    make: async () => {
      let skewMs = 0;
      const hashes = new Map<string, Map<string, string>>();
      const control = memoryControl({ now: () => new Date(Date.now() + skewMs), hashes });
      return {
        control,
        done: async () => undefined,
        seedRowHash: async (stepId, legacyId, stored) => {
          (hashes.get(stepId) ?? hashes.set(stepId, new Map()).get(stepId)!).set(legacyId, stored);
        },
        elapse: async (runId, stepId, seconds) => {
          // the clock moves on and the step's latest checkpoint is written again (same count, so it is not stale)
          const last = await control.lastCheckpoint(stepId);
          assert.ok(last !== undefined && last.runId === runId, 'the step has a checkpoint in this run');
          skewMs += seconds * 1000;
          await control.checkpoint(runId, stepId, last.watermark, last.rowsDone);
        },
      };
    },
  },
];

if (pgUrl !== undefined) {
  cases.push({
    name: 'postgres',
    make: async () => {
      const host = new URL(pgUrl).hostname;
      assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(host), 'MIGKIT_PG_URL must be a database on this machine');
      const pg = (await import('pg')).default;
      const client = new pg.Client({ connectionString: pgUrl });
      await client.connect();
      const schema = `mig_t_${randomBytes(4).toString('hex')}`;
      const log: string[] = [];
      const db: Db = { query: (sql, params) => (log.push(sql), client.query(sql, params)) };
      await initControl(db, { schema });
      log.length = 0;
      const others: InstanceType<typeof pg.Client>[] = [];
      return {
        control: pgControl(db, { schema }),
        reinit: () => initControl(db, { schema }),
        second: async () => {
          const other = new pg.Client({ connectionString: pgUrl });
          await other.connect();
          others.push(other);
          return pgControl({ query: (sql, params) => other.query(sql, params) }, { schema });
        },
        raw: { schema },
        elapse: async (runId, stepId, seconds) => {
          await client.query(`UPDATE ${schema}.checkpoint SET started_at = updated_at - make_interval(secs => $3) WHERE run_id = $1::uuid AND step_id = $2`, [runId, stepId, seconds]);
        },
        statements: () => [...log],
        seedRowHash: async (stepId, legacyId, stored) => {
          await client.query(`INSERT INTO ${schema}.rowhash (step_id, legacy_id, md5) VALUES ($1, $2, $3) ON CONFLICT (step_id, legacy_id) DO UPDATE SET md5 = EXCLUDED.md5`, [stepId, legacyId, stored]);
        },
        done: async () => {
          for (const o of others) await o.end().catch(() => undefined);
          await client.query(`DROP SCHEMA ${schema} CASCADE`);
          await client.end();
        },
      };
    },
  });
}
