import { Injectable, type OnModuleInit } from '@nestjs/common';
import { isUuid, type RowValuesInput, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import type { Actor } from '../../../../common/request-context';
import type { DB } from '../../../../db/schema.generated';
import { loadTableByKey } from '../../../functions/table-by-key';
import { RowWriter } from '../../../rows/row-writer';
import { isEngineType } from '../../../tables/ddl/column-types';
import { TableCatalog } from '../../../tables/table-catalog';
import { registerEngineHandler } from '../../jobs/engine-job-runner';
import type { JobRow } from '../../jobs/engine-jobs.service';
import { renderMapping } from '../../templates';
import { failureOf, loadRunFacts, permanent } from './support';
import { selectRowById } from '../../row-sql';
import { isObject } from '../../../../common/is-object';

// Track D Task 9: the `create_row` and `update_row` emitter targets. Single-phase: no external call, the write is one
// transaction with the job's own bookkeeping (a row and its `jobs.result` commit together, so a redelivery after the
// commit finds the job done).
//
// The payload is Task 8's `{actionId, eventId, runId, rowRef, config, payload}`; `config = {table, rowRef?, mapping}`.
// The mapping is rendered over `{payload, run, row}` (`row` = `payload.row`, which a bound run's default payload carries,
// so `$.row.vendor` and `$.payload.row.vendor` are the same cell). The write is the workflow's service identity (Q7:
// full data access inside its own workspace, no user), origin 'workflow', `runId` = the run (its history row names it).
//
// `opts.runId` is also RowWriter's engine gate for the status column ('workflow' + runId may write it), so a mapping must
// never be able to name one: a status column in the mapping is refused before anything is written (permanent
// `invalid_values`), otherwise a workflow design could move any row of any bound table to any state, skipping the
// transition pipeline (access, checks, timers, history).

/** `{payload, run, row}`: the root the mapping and `rowRef` render over. */
const rootOf = (payload: unknown, run: unknown): Record<string, unknown> => ({ payload, run, row: isObject(payload) && isObject(payload.row) ? payload.row : null });

/** The id a rendered `rowRef` names: a uuid string, the `{id}` of a link cell, or a link cell list of exactly one. */
export function rowIdOf(input: unknown): string | null {
  const v = Array.isArray(input) && input.length === 1 ? input[0] : input;
  const s = typeof v === 'string' ? v.trim() : isObject(v) && typeof v.id === 'string' ? v.id.trim() : '';
  return isUuid(s) ? s.toLowerCase() : null;
}

/** The status-type columns named by `mapping` (engine columns: only the transition pipeline may write them). */
export function engineColumnsIn(table: TableMeta, mapping: Record<string, unknown>): string[] {
  return Object.keys(mapping).filter((k) => {
    const col = table.columnsByKey.get(k);
    return col !== undefined && isEngineType(col.type);
  });
}

@Injectable()
export class RowTargetHandler implements OnModuleInit {
  constructor(
    private readonly catalog: TableCatalog,
    private readonly rows: RowWriter,
  ) {}

  onModuleInit(): void {
    registerEngineHandler('create_row', { handle: (tx, job) => this.#write('create_row', tx, job) });
    registerEngineHandler('update_row', { handle: (tx, job) => this.#write('update_row', tx, job) });
  }

  async #write(kind: 'create_row' | 'update_row', tx: Transaction<DB>, job: JobRow): Promise<Record<string, unknown>> {
    const ws = job.workspaceId;
    const p = job.payload as { config?: unknown; payload?: unknown };
    const config = isObject(p.config) ? p.config : {};
    const tableKey = typeof config.table === 'string' ? config.table.trim() : '';
    if (tableKey === '') throw permanent(`invalid_config: ${kind} has no config.table`);
    const mapping = config.mapping === undefined ? {} : config.mapping;
    if (!isObject(mapping)) throw permanent(`invalid_config: ${kind} config.mapping must be an object`);

    const run = await loadRunFacts(tx, ws, job.runId);
    const root = rootOf(p.payload ?? {}, run?.view ?? null);
    // the workflow the run belongs to is the actor; a job without its run (deleted with the workspace's workflow) has none
    if (run === null) throw permanent(`not_found: run ${job.runId ?? '(none)'} of ${kind} job`);
    const actor: Actor = { kind: 'workflow', userId: null, workflowId: run.workflowId, roles: [], attributes: {} };

    try {
      const table = await loadTableByKey(this.catalog, tx, ws, tableKey).catch((err: unknown) => {
        if (err instanceof PlatformError && err.code === 'not_found') throw new PlatformError('not_found', `no live table with key '${tableKey}'`);
        throw err;
      });
      const engine = engineColumnsIn(table, mapping);
      if (engine.length > 0) {
        throw new PlatformError('invalid_values', `${engine.map((k) => `'${k}'`).join(', ')}: written only by the workflow (a status column cannot be mapped)`);
      }
      const rendered = renderMapping(mapping, root);
      const values = (isObject(rendered) ? rendered : {}) as RowValuesInput;
      // the run's chain: the row events this write publishes count from the job's depth (the loop guard follows them)
      const opts = { runId: job.runId as string, depth: job.depth, rootRunId: job.rootRunId };

      if (kind === 'create_row') {
        const row = await this.rows.write(tx, table, null, values, 'workflow', actor, opts);
        return { rowId: row.id, tableId: table.table.id };
      }

      const target = rowIdOf(renderMapping(typeof config.rowRef === 'string' ? config.rowRef : null, root));
      if (target === null) throw new PlatformError('invalid_values', 'rowRef did not resolve to a row id', { errors: { rowRef: 'not a row id' } });
      // an update never creates: RowWriter would insert a row for an id it does not know, so check first and pin the version
      const cur = (
        await selectRowById<{ version: number }>(table, target, { columns: sql`version`, live: true }).execute(tx)
      ).rows[0];
      if (!cur) throw new PlatformError('not_found', `rowRef ${target} names no row of '${tableKey}'`);
      const row = await this.rows.write(tx, table, target, values, 'workflow', actor, { ...opts, expectedVersion: cur.version });
      return { rowId: row.id, tableId: table.table.id };
    } catch (err) {
      throw failureOf(err);
    }
  }
}
