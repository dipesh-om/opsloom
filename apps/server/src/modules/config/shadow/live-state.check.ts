import type { CellValue, CheckFinding, EffectiveAccess, PreCall, TableMeta, Verdict } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { evaluateSample, selectRowById, engineRuleRefs, transitionExprs, type EngineRuleEnv, type TransitionRow } from '../../engine/engine.service';
import { todayIn } from '../../rules/dto';
import { toRowDTO } from '../../rows/row-mapper';
import { withRole } from '../../tables/ddl/ddl-executor';
import { TableCatalog } from '../../tables/table-catalog';
import type { CheckInput, PlanCheck } from '../plan/checks';
import { workflowsToReplay, writesBeforeCommit } from './replay.check';
import { boundedBy, shadowBudget, withStatementTimeout } from './shadow-budget';
import { shadowSnapshot } from './shadow-graph';
import { overlaySource, ruleOverlay } from './shadow-rules';

/** The most records read per state of a workflow (`liveStateCap`): a state holding more is judged on its newest records, and the finding says so. */
export const liveStateCap = 2000;
/** At most this many record keys per finding (the same cap as the other data checks). */
const KEYS = 20;

const find = (verdict: Verdict, objectId: string, code: string, message: string, count?: number, recordKeys?: string[]): CheckFinding => ({
  check: 'live_state',
  verdict,
  objectId,
  code,
  message,
  ...(count !== undefined ? { count } : {}),
  ...(recordKeys !== undefined && recordKeys.length > 0 ? { recordKeys: recordKeys.slice(0, KEYS) } : {}),
});

const catalog = new TableCatalog();

interface LiveRecord {
  /** `table #record number`, else `workflow #run number`. */
  key: string;
  /** null: the run is bound to no readable row. */
  values: Record<string, unknown> | null;
}

/**
 * Judges what a plan does to the records that sit in a state now: a state the package removes while records are in it blocks; a transition out of a state that
 * would fail on a record (a rule that errors, a transform that throws) blocks, with the count and the record keys. Everything is read in memory (the shadow graph
 * is never written) in the plan's read-only reader; record values are used to evaluate and go into no finding, log or error.
 */
export const liveStateCheck: PlanCheck = {
  name: 'live_state',
  async run(i: CheckInput): Promise<CheckFinding[]> {
    const keys = workflowsToReplay(i.desired, i.changes).filter((k) => i.changes.some((c) => c.kind === 'workflow' && c.key === k));
    if (keys.length === 0) return [];
    const overlay = ruleOverlay(i.desired, i.changes);
    return i.reader((tx) =>
      withStatementTimeout(tx, boundedBy(i, shadowBudget.readMs), async () => {
        const ws = i.ctx.workspaceId;
        const out: CheckFinding[] = [];
        const ids = async (table: 'forms' | 'functions' | 'data_tables'): Promise<Map<string, string>> =>
          new Map((await sql<{ key: string; id: string }>`select key, id from ${sql.table(`public.${table}`)} where workspace_id = ${ws}::uuid`.execute(tx)).rows.map((r) => [r.key, r.id]));
        const lookups = { formIds: await ids('forms'), functions: await ids('functions'), tables: await ids('data_tables') };
        const tz = (await sql<{ tz: string | null }>`select settings ->> 'timezone' tz from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.tz ?? null;
        const renamedFrom = new Map(i.changes.filter((c) => c.kind === 'workflow' && c.op === 'rename' && c.fromKey !== undefined).map((c) => [c.key, c.fromKey!]));
        const deadlineAt = Date.now() + boundedBy(i, shadowBudget.replayMs);

        for (const key of keys) {
          const objectId = `workflow:${key}`;
          const live = (
            await sql<{ id: string; v: string | null }>`select id, published_version_id v from public.workflows where workspace_id = ${ws}::uuid and key = ${renamedFrom.get(key) ?? key}`.execute(tx)
          ).rows[0];
          // a workflow the workspace does not hold yet, or has not published, has no records in a state
          if (!live || live.v === null) continue;
          const graph = shadowSnapshot(i.desired, key, lookups);
          if (!graph) {
            out.push(find('blocks', objectId, 'could_not_check', 'The live-state check could not run: the package holds no readable graph for this workflow'));
            continue;
          }
          const states = (await sql<{ id: string; key: string }>`select id, key from public.states where workspace_id = ${ws}::uuid and version_id = ${live.v}::uuid order by key`.execute(tx)).rows;
          const envs = new Map<string, EngineRuleEnv | undefined>();
          const write = new Map<string, boolean>();
          const failing = new Map<string, { n: number; seen: number; keys: string[] }>();
          for (const state of states) {
            if (Date.now() > deadlineAt) {
              out.push(find('warns', objectId, 'live_state_not_judged', 'The live-state check reached its time limit before every state of this workflow was read'));
              break;
            }
            const { records, total } = await recordsIn(tx, ws, live.id, state.id);
            if (total === 0) continue;
            if (!graph.version.states.some((s) => s.key === state.key)) {
              out.push(find('blocks', objectId, 'state_removed_with_records', `State "${state.key}" is removed while ${total} records are in it`, total, records.map((r) => r.key)));
              continue;
            }
            if (total > records.length) out.push(find('warns', objectId, 'live_state_capped', `State "${state.key}" holds ${total} records: the newest ${records.length} were judged`, total));
            for (const t of graph.version.transitions.filter((x) => x.fromStateKey === state.key)) {
              const row = graph.transitions.get(t.key);
              if (!row) continue;
              if (!write.has(t.key)) write.set(t.key, writesBeforeCommit(i.desired, (row.pre_calls ?? []) as PreCall[]));
              // a write before the commit is never run: the transition is left out
              if (write.get(t.key)) continue;
              const slot = failing.get(`${state.key}/${t.key}`) ?? { n: 0, seen: 0, keys: [] };
              failing.set(`${state.key}/${t.key}`, slot);
              for (const r of records) {
                if (Date.now() > deadlineAt) break;
                slot.seen++;
                try {
                  const asOf = todayIn(tz, new Date());
                  const envKey = `${t.key}|${asOf}`;
                  if (!envs.has(envKey)) {
                    const refs = engineRuleRefs(transitionExprs(row));
                    envs.set(envKey, refs.length === 0 && overlay.size === 0 ? undefined : { rules: await overlaySource(tx, ws, overlay, refs, asOf), asOf, tz, sourceAt: (x, d) => overlaySource(tx, ws, overlay, x, d) });
                  }
                  const env = envs.get(envKey);
                  const ev = await evaluateSample({
                    workspaceId: ws,
                    version: graph.version,
                    transition: row as TransitionRow,
                    rowSnapshot: r.values,
                    input: {},
                    // judged as the owner: what is asked is what the graph does to the record, not who may move it
                    actor: { roles: ['owner'], attributes: {} },
                    recordedCalls: {},
                    ...(env ? { ruleEnv: env } : {}),
                  });
                  if (ev.errors.length > 0) {
                    slot.n++;
                    slot.keys.push(r.key);
                  }
                } catch (err) {
                  // the code only: the message of an error can quote a value of the record
                  void (err instanceof PlatformError ? err.code : 'internal');
                  slot.n++;
                  slot.keys.push(r.key);
                }
              }
            }
          }
          for (const [where, s] of failing) {
            if (s.n === 0) continue;
            const [stateKey, transitionKey] = where.split('/');
            out.push(find('blocks', objectId, 'transition_errors', `Transition "${transitionKey}" from state "${stateKey}" would fail on ${s.n} of ${s.seen} records`, s.n, s.keys));
          }
        }
        return out;
      }),
    );
  },
};

/** The records of the runs that are in a state now (the newest `liveStateCap`), and how many there are. Runs bound to no row count as one record each, with no values. */
async function recordsIn(tx: Parameters<Parameters<CheckInput['reader']>[0]>[0], ws: string, workflowId: string, stateId: string): Promise<{ records: LiveRecord[]; total: number }> {
  const total = Number(
    (await sql<{ n: string }>`select count(*)::text n from public.workflow_runs where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid and current_state_id = ${stateId}::uuid and status = 'running'`.execute(tx)).rows[0]!.n,
  );
  if (total === 0) return { records: [], total };
  const runs = (
    await sql<{ run_no: string; table_id: string | null; row_id: string | null }>`
      select run_no::text, table_id, row_id from public.workflow_runs
      where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid and current_state_id = ${stateId}::uuid and status = 'running'
      order by created_at desc, id desc limit ${liveStateCap}`.execute(tx)
  ).rows;
  const metas = new Map<string, TableMeta | null>();
  const records: LiveRecord[] = [];
  for (const r of runs) {
    if (r.table_id === null || r.row_id === null) {
      records.push({ key: `workflow #${r.run_no}`, values: null });
      continue;
    }
    if (!metas.has(r.table_id)) metas.set(r.table_id, await catalog.load(tx, r.table_id, { workspaceId: ws }).catch(() => null));
    const meta = metas.get(r.table_id) ?? null;
    const rec = meta ? await withRole(tx, 'wb_app', async () => (await selectRowById(meta, r.row_id!).execute(tx)).rows[0] as Record<string, unknown> | undefined) : undefined;
    if (!meta || !rec) {
      records.push({ key: `workflow #${r.run_no}`, values: null });
      continue;
    }
    const access = { actions: [], columns: Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, 'edit'])) } as unknown as EffectiveAccess;
    records.push({ key: `${meta.table.key} #${String(rec.row_no)}`, values: { ...(toRowDTO(meta, rec, access).values as Record<string, CellValue>) } });
  }
  return { records, total };
}
