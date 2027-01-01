import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type Transaction } from 'kysely';
import type { DB } from '../../../../db/schema.generated';
import { COMMIT_LOCK_TIMEOUT, COMMIT_STATEMENT_TIMEOUT, setCommitTimeouts } from './commit.stage';

/** What a commit runs first, as the database would see it (a dummy driver records the statements). */
async function statements(): Promise<string[]> {
  const seen: string[] = [];
  const db = new Kysely<DB>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
    log: (e) => void seen.push(`${e.query.sql} ${JSON.stringify(e.query.parameters)}`),
  });
  await setCommitTimeouts(db as unknown as Transaction<DB>);
  return seen;
}

describe('[platform] the commit of a move answers a lock wait with a lock error, not a statement timeout (#968)', () => {
  it('sets a lock_timeout just under the 5 s statement timeout, for this transaction only', async () => {
    const s = (await statements()).join('\n');
    expect(COMMIT_STATEMENT_TIMEOUT).toBe('5s');
    expect(s).toContain(`statement_timeout`);
    expect(s).toContain(`lock_timeout`);
    expect(s).toContain(COMMIT_LOCK_TIMEOUT);
    expect(s).toMatch(/true/); // transaction-local (set_config(..., true))
    expect(parseFloat(COMMIT_LOCK_TIMEOUT)).toBeLessThan(5000); // so a wait the statement timeout would end ends as a lock wait first
  });
});
