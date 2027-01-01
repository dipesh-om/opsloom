import type { Pool } from 'pg';
import { DbService } from '../../db/db.service';
import { DdlPool } from '../../db/ddl-pool';

/** Test support: a real DbService over a fake pg pool that logs every statement (no database). */
const NO_DDL = new DdlPool(
  { DATABASE_URL_DDL: 'postgresql://unused@127.0.0.1:5432/postgres' },
  { pool: { connect: () => Promise.reject(new Error('no DDL in this test')), end: async () => undefined } },
);

export interface Stmt {
  sql: string;
  params: unknown[];
}

export function fakeDb(reply: (sql: string, params: unknown[]) => unknown[] = () => []) {
  const log: Stmt[] = [];
  let committed = 0;
  let rolledBack = 0;
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      const flat = text.replace(/\s+/g, ' ').trim();
      log.push({ sql: flat, params });
      if (/^commit/i.test(flat)) committed++;
      if (/^rollback/i.test(flat)) rolledBack++;
      const rows = reply(flat, params);
      return { command: 'SELECT', rowCount: rows.length, rows };
    },
    release: () => undefined,
  };
  const db = new DbService({ connect: async () => client } as unknown as Pool, NO_DDL);
  return {
    db,
    log,
    stmts: () => log.filter((s) => !/^(begin|commit|rollback|release|set |select set_config)/i.test(s.sql)),
    commits: () => committed,
    rollbacks: () => rolledBack,
  };
}
