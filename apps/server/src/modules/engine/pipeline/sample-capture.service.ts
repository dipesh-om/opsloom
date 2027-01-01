import { Injectable } from '@nestjs/common';
import { renderInputs } from '@wb/forms/logic';
import { type PreCall, SYSTEM_COLUMN_KEYS, type WorkflowSample, type WorkflowSampleFromDryRun } from '@wb/types';
import { notFound, PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { RowsService } from '../../rows/rows.service';
import { TableCatalog } from '../../tables/table-catalog';
import { GraphRepo } from '../graph.repo';
import { maskedPaths, maskSecretKeys } from '../mask-secret-keys';
import { renderMapping } from '../templates';
import { type SampleSnapshot, WorkflowSamplesService } from '../samples/samples.service';
import { WorkflowsService } from '../workflows.service';
import { SqlPreCallLedger } from './pre-call.port';
import { RunAccess } from './run-access';

/** One recorded answer above this is dropped, not cut. */
const SAMPLE_CAP_BYTES = 256 * 1024;
const MAX_ANSWER_BYTES = 64 * 1024;

interface RunForCapture {
  id: string;
  version_id: string;
  run_no: string | number;
  status: string;
  context: unknown;
  depth: number;
  correlation_key: string | null;
  started_by: string | null;
  started_by_roles: string[];
  parent_run_id: string | null;
}

/** `calls.<key>` as the pipeline builds it (the pre-call's `map` over status and body), masked and bounded; null when it must not be stored. */
export function shapeAnswer(map: Record<string, string>, got: { status: number | null; output: unknown }): Record<string, unknown> | null {
  const answer = renderMapping(map, { status: got.status, body: got.output });
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return null;
  const masked = maskSecretKeys(answer as Record<string, unknown>);
  return Buffer.byteLength(JSON.stringify(masked)) > MAX_ANSWER_BYTES ? null : masked;
}

/** System fields of a row: not column data, so reading one reveals nothing a column level could hide. */
const SYSTEM_FIELDS: ReadonlySet<string> = new Set(['id', ...SYSTEM_COLUMN_KEYS]);

/**
 * Whether a pre-call's input templates MAY read data the saver cannot see in full (rule 6, ce-l1's condition: anything not
 * determinable is unsafe). By text, conservative. Unsafe: the whole `{{row}}`; a column the saver sees hidden or masked; a key
 * that is not one of the table's columns (`known`); a path that goes below the column (`row.link.field`, `row.a.b`: a link or
 * lookup column reaches into another table, whose levels the snapshot does not carry); and a computed key (`row[x]`); any read of `run.context`, of the whole `run` or of a computed `run[x]` key (the context is what earlier transitions wrote). The
 * exact-input match against the ledger (see `#recordCalls`) is the second guard: it fails closed on whatever this misses.
 */
export function readsUnseenColumn(inputs: unknown, unseen: ReadonlySet<string>, known?: ReadonlySet<string>): boolean {
  const text = JSON.stringify(inputs ?? {});
  // `run.context` is what earlier transitions wrote, possibly from a column the saver cannot see: any read of it (or of the whole
  // `run`, or a computed `run[...]` key) is undeterminable
  for (const m of text.matchAll(/\brun\b(\s*\.\s*context\b|\s*\[|(?!\s*\.))/g)) if (m[1] !== undefined) return true;
  const SEG = /\s*\.\s*[A-Za-z0-9_]+|\s*\[\s*\\?["'][^"'\\]+\\?["']\s*\]|\s*\[/y;
  for (const m of text.matchAll(/\brow\b/g)) {
    const keys: string[] = [];
    let at = (m.index ?? 0) + 3;
    for (;;) {
      SEG.lastIndex = at;
      const seg = SEG.exec(text);
      if (!seg) break;
      at = SEG.lastIndex;
      const t = seg[0].trim();
      if (t === '[') return true; // a computed key: not determinable
      keys.push(t.startsWith('.') ? t.slice(1).trim() : /["']([^"'\\]+)/.exec(t)![1]!);
    }
    if (keys.length === 0) {
      if (unseen.size > 0) return true; // the whole row, while some column is unseen
      continue;
    }
    if (keys.length > 1) return true; // below the column: a link/lookup reaching into another table
    const key = keys[0]!;
    if (unseen.has(key)) return true;
    if (known !== undefined && !known.has(key) && !SYSTEM_FIELDS.has(key)) return true;
  }
  return false;
}

/**
 * SP2-02 slice 2: save the inputs of a dry run as a sample. The server reads the run's row ITSELF, as the saver
 * (`RowsService.get` with masks: hidden columns absent, masked columns shown masked), so the snapshot holds nothing the
 * saver could not see. The columns they cannot see are listed by key (`hiddenColumns`), never with a value. The saver's own
 * roles and attributes become the sample's actor. Secret-looking column keys are stored `•••` as well.
 */
@Injectable()
export class SampleCaptureService {
  constructor(
    private readonly db: DbService,
    private readonly workflows: WorkflowsService,
    private readonly samples: WorkflowSamplesService,
    private readonly runAccess: RunAccess,
    private readonly catalog: TableCatalog,
    private readonly rows: RowsService,
    private readonly graphs: GraphRepo,
    private readonly ledger: SqlPreCallLedger,
  ) {}

  async fromDryRun(ctx: TenantContext, workflowId: string, req: WorkflowSampleFromDryRun): Promise<WorkflowSample> {
    await this.db.withTenantRead(ctx, async (tx) => {
      if (!(await this.workflows.canDesign(tx, ctx, workflowId))) throw new PlatformError('missing_permission', 'You need the design_workflows permission or design access to this workflow', { permission: 'design_workflows' });
    });
    await this.samples.takeWriteToken(ctx, workflowId); // before any run or row read
    const run = await this.db.withTenantRead(ctx, (tx) =>
      tx.selectFrom('workflow_runs').select(['id', 'workflow_id', 'version_id', 'table_id', 'row_id', 'started_by', 'run_no', 'status', 'context', 'depth', 'correlation_key', 'started_by_roles', 'parent_run_id']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', req.runId).executeTakeFirst(),
    );
    // the run must be this workflow's and readable by the saver: the same 404 as a missing one
    if (!run || run.workflow_id !== workflowId || !(await this.runAccess.canRead(ctx, { id: run.id, workflowId: run.workflow_id, tableId: run.table_id, rowId: run.row_id, startedBy: run.started_by }))) throw notFound();
    const snap = await this.#snapshot(ctx, run.table_id, run.row_id);
    if (req.recordCalls) {
      const recorded = await this.#recordCalls(ctx, run, req, snap);
      snap.recordedCalls = recorded.answers;
      snap.unrecordedCalls = recorded.skipped;
      // a sample over its 256 KB cap is refused whole: shed recordings (last first) instead, and list them
      const rest = Buffer.byteLength(JSON.stringify([snap.rowSnapshot, req.input, req.expected ?? {}])) + 4096;
      for (const key of Object.keys(snap.recordedCalls).reverse()) {
        if (rest + Buffer.byteLength(JSON.stringify(snap.recordedCalls)) <= SAMPLE_CAP_BYTES) break;
        delete snap.recordedCalls[key];
        snap.unrecordedCalls.push(key);
      }
      snap.unrecordedCalls.sort();
    }
    return this.samples.createFromSnapshot(
      ctx,
      workflowId,
      { name: req.name, transitionKey: req.transitionKey, input: req.input, expected: req.expected, actor: { roles: [...ctx.actor.roles], attributes: { ...ctx.actor.attributes } } },
      snap,
    );
  }

  /**
   * The answers of the transition's pre-calls the dry run just made, as `calls.<key>` (the pre-call's own `map` over the
   * logged status and body). The pre-calls are the ones of the RUN's version. A pre-call is recorded only when the ledger row
   * of this run and operation has exactly the inputs the SAVER's own render gives (row = their snapshot, hidden columns absent;
   * their input and actor): a call made over a value they cannot see renders differently for them and never matches, however
   * many pre-calls share an operation. Also skipped: inputs that read an unseen column (`readsUnseenColumn`), no ledger row, a
   * non-object answer, one above 64 KB (never truncated). Secret-looking keys of an answer are stored `•••`. Every pre-call
   * not recorded is listed by key.
   */
  async #recordCalls(ctx: TenantContext, run: RunForCapture, req: WorkflowSampleFromDryRun, snap: SampleSnapshot): Promise<{ answers: Record<string, unknown>; skipped: string[] }> {
    const pres = await this.db.withTenantRead(ctx, async (tx) => {
      const t = (await this.graphs.rows(tx, ctx.workspaceId, run.version_id)).transitions.find((x) => x.key === req.transitionKey);
      return (t?.pre_calls ?? []) as PreCall[];
    });
    const unseen = new Set([...snap.hiddenColumns, ...snap.maskedColumns]);
    const known = new Set([...Object.keys(snap.rowSnapshot ?? {}), ...unseen]);
    const template = {
      row: snap.rowSnapshot,
      input: req.input,
      // `context` is left empty on purpose: a render that reads it differs from the executed one, so it never matches the ledger
      run: { id: run.id, runNo: Number(run.run_no), status: run.status, context: {}, depth: run.depth, correlationKey: run.correlation_key, startedBy: run.started_by, startedByRoles: run.started_by_roles, parentRunId: run.parent_run_id },
      actor: { id: ctx.actor.userId, kind: ctx.actor.kind, roles: ctx.actor.roles, attributes: ctx.actor.attributes },
    };
    const answers: Record<string, unknown> = {};
    const skipped: string[] = [];
    for (const pre of pres) {
      const answer = readsUnseenColumn(pre.inputs, unseen, known) ? null : await this.#answerOf(ctx, run.id, pre, (renderInputs(pre.inputs ?? {}, template) ?? {}) as Record<string, unknown>);
      if (answer === null) skipped.push(pre.key);
      else Object.defineProperty(answers, pre.key, { value: answer, enumerable: true, writable: true, configurable: true });
    }
    return { answers, skipped: skipped.sort() };
  }

  async #answerOf(ctx: TenantContext, runId: string, pre: PreCall, inputs: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const got = await this.ledger.latestAnswer(ctx, { runId, operation: pre.operation, inputs });
    if (!got) return null;
    return shapeAnswer(pre.map ?? {}, got);
  }

  async #snapshot(ctx: TenantContext, tableId: string | null, rowId: string | null): Promise<SampleSnapshot> {
    if (tableId === null || rowId === null) return { rowSnapshot: null, hiddenColumns: [], maskedColumns: [] };
    const table = await this.db.withTenantRead(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    const row = await this.rows.get(ctx, table, rowId, { masks: true }); // not_found when the saver cannot read the row
    const values = maskSecretKeys(row.values);
    const keys = [...table.columnsByKey.values()].filter((c) => !c.isSystem && c.deletedAt === null).map((c) => c.key);
    return {
      rowSnapshot: values,
      hiddenColumns: keys.filter((k) => !Object.hasOwn(row.values, k)).sort(),
      maskedColumns: [...new Set([...(row.masked ?? []), ...maskedPaths(values)])].sort(),
    };
  }
}
