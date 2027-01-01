import type { Change, PackageModel } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { withRole } from '../../tables/ddl/ddl-executor';
import { WORKFLOW_SAMPLES_MAX } from '@wb/types';
import { workflowParts } from './appliers/workflow-parts';
import { assignSampleKeys, storedSampleKey } from '../export/export-workflows';

/** The tables whose archived rows keep their key (a new row under it would clash with the unique key). */
const ARCHIVED: Record<'function' | 'form' | 'rule', { table: 'functions' | 'forms' | 'rules' }> = { function: { table: 'functions' }, form: { table: 'forms' }, rule: { table: 'rules' } };

/**
 * What the workspace holds that makes a change of the package fail in the middle of the apply, found before anything is written (and again under the
 * apply's lock): a key that is archived (a function, form or rule keeps its key when archived, so it cannot be added again), a function, rule or workflow
 * that holds a draft (somebody's unfinished work is never overwritten), and a rule whose effective date can no longer be taken (before today, or before the
 * date of the published version: the publish refuses it). Refuses with codes and object ids only.
 * `today` is the workspace's date; `current` and `desired` are the states of the plan.
 */
export async function assertPreflight(tx: Transaction<DB>, ws: string, changes: readonly Change[], current: PackageModel, desired: PackageModel, today: string): Promise<void> {
  const keys = (kind: string, ops: Change['op'][]): string[] => changes.filter((c) => c.kind === kind && ops.includes(c.op)).map((c) => c.key);
  const ids = (kind: string, keysOf: string[]): string[] => keysOf.map((k) => `${kind}:${k}`).sort();

  for (const kind of ['function', 'form', 'rule'] as const) {
    const added = keys(kind, ['add']);
    if (added.length === 0) continue;
    const { table } = ARCHIVED[kind];
    const rows = await withRole(tx, 'wb_app', async () => (await sql<{ key: string }>`select key from ${sql.table(`public.${table}`)} where workspace_id = ${ws}::uuid and archived_at is not null and key = any(${added}::text[])`.execute(tx)).rows);
    if (rows.length > 0) throw new PlatformError('invalid_definition', 'A removed object cannot be added again under the same key', { reason: `${kind}_removed_and_readded`, objects: ids(kind, rows.map((r) => r.key)) });
  }

  const held: string[] = [];
  const draftOf = async (kind: 'function' | 'rule' | 'workflow', changed: string[], q: (k: string[]) => Promise<{ key: string }[]>): Promise<void> => {
    if (changed.length > 0) held.push(...ids(kind, (await withRole(tx, 'wb_app', () => q(changed))).map((r) => r.key)));
  };
  await draftOf('function', keys('function', ['change']), async (k) => (await sql<{ key: string }>`select f.key from public.function_versions v join public.functions f on f.id = v.function_id and f.workspace_id = v.workspace_id where v.workspace_id = ${ws}::uuid and v.status = 'draft' and f.key = any(${k}::text[])`.execute(tx)).rows);
  await draftOf('rule', keys('rule', ['change']), async (k) => (await sql<{ key: string }>`select r.key from public.rule_versions v join public.rules r on r.id = v.rule_id and r.workspace_id = v.workspace_id where v.workspace_id = ${ws}::uuid and v.status = 'draft' and r.key = any(${k}::text[])`.execute(tx)).rows);
  await draftOf('workflow', keys('workflow', ['change']), async (k) => (await sql<{ key: string }>`select w.key from public.workflow_versions v join public.workflows w on w.id = v.workflow_id and w.workspace_id = v.workspace_id where v.workspace_id = ${ws}::uuid and v.status = 'draft' and w.key = any(${k}::text[])`.execute(tx)).rows);
  if (held.length > 0) throw new PlatformError('conflict', 'An object of the package has a draft somebody is working on', { reason: 'draft_exists', objects: held.sort() });

  assertInvokerKeys(changes, desired);
  await assertWorkflowExtras(tx, ws, changes, current, desired);

  const late = lateRules(changes, current, desired, today);
  if (late.length > 0) throw new PlatformError('invalid_definition', 'A rule of the package starts before the date a new version may take', { reason: 'rule_effective_date_past', objects: late });
}

/**
 * The rules the package adds or changes whose effective date cannot be taken: before `today`, or before the date of the version the workspace holds. A rule file
 * with no date (or a null one) takes today's date at the publish, so it is late only when the held version starts after today. Ids, sorted.
 */
export function lateRules(changes: readonly Change[], current: PackageModel, desired: PackageModel, today: string): string[] {
  return changes
    .filter((c) => c.kind === 'rule' && (c.op === 'add' || c.op === 'change'))
    .filter((c) => {
      const on = desired.rules[c.key]?.rule.effectiveFrom ?? today; // no date in the file: the publish takes today's date
      const was = c.op === 'change' ? current.rules[c.key]?.rule.effectiveFrom : undefined;
      return on < today || (typeof was === 'string' && on < was);
    })
    .map((c) => c.id)
    .sort();
}

/** A key that names a credential (`api_token_chase`, `Daily-Secret`): schedule keys appear in warnings, the audit and the environment files' lists, so they may not read as a secret. */
const SECRET_LIKE_KEY = /secret|token|passw(or)?d|credential|apikey|privatekey/;
const secretLike = (key: string): boolean => SECRET_LIKE_KEY.test(key.toLowerCase().replace(/[^a-z0-9]/g, ''));

/**
 * The schedule invoker keys of a workflow the package adds or changes, checked by their names alone (no read of the workspace): a key that looks like a secret
 * is refused. (Two invokers with one key are refused earlier, as an `unsupported_change`.) Refuses with codes and workflow ids only, never a key. (A key held by an invoker the files do not show is
 * `workflow_invoker_key_taken`, below.)
 */
function assertInvokerKeys(changes: readonly Change[], desired: PackageModel): void {
  const secret: string[] = [];
  for (const c of changes) {
    if (c.kind !== 'workflow' || (c.op !== 'add' && c.op !== 'change')) continue;
    const invokers = desired.workflows[c.key]?.workflow.invokers ?? [];
    const id = `workflow:${c.key}`;
    if (invokers.some((i) => i.kind === 'schedule' && secretLike(i.key))) secret.push(id);
  }
  if (secret.length > 0) throw new PlatformError('invalid_definition', 'A schedule invoker of the package has a key that looks like a secret', { reason: 'workflow_invoker_key_secret_like', objects: secret.sort() });
}

/**
 * What the workspace holds that makes the invokers and samples of a workflow fail half way: an invoker to change or remove that has no stored key (made before
 * keys were stored: the file's key is a made-up one, the apply cannot find the row), an event type an invoker names that does not exist, a sample name that is
 * taken by a sample the files do not show, an invoker key that a hidden invoker holds, and more samples than a workflow keeps. Refuses with codes and workflow ids only.
 */
async function assertWorkflowExtras(tx: Transaction<DB>, ws: string, changes: readonly Change[], current: PackageModel, desired: PackageModel): Promise<void> {
  const unstored: string[] = [];
  const keyTaken: string[] = [];
  const sampleKeyTaken: string[] = [];
  const noEvent: string[] = [];
  const taken: string[] = [];
  const over: string[] = [];
  for (const c of changes) {
    if (c.kind !== 'workflow' || c.op !== 'change') continue;
    const parts = workflowParts(current, desired, c.key);
    const id = `workflow:${c.key}`;
    const touched = [...parts.invokers.change.map((i) => i.key), ...parts.invokers.remove];
    if (touched.length > 0) {
      const have = await withRole(tx, 'wb_app', async () => (await sql<{ key: string }>`select i.key from public.invokers i join public.workflows w on w.id = i.workflow_id and w.workspace_id = i.workspace_id where i.workspace_id = ${ws}::uuid and w.key = ${c.key} and w.archived_at is null and i.key = any(${touched}::text[])`.execute(tx)).rows);
      if (new Set(have.map((r) => r.key)).size !== new Set(touched).size) unstored.push(id);
    }
    // a new invoker whose key a stored invoker the files do not show already holds (its signal transition or table is gone from the export) would hit the unique index
    const fresh = parts.invokers.add.map((i) => i.key);
    if (fresh.length > 0) {
      const held = await withRole(tx, 'wb_app', async () => (await sql<{ key: string }>`select i.key from public.invokers i join public.workflows w on w.id = i.workflow_id and w.workspace_id = i.workspace_id where i.workspace_id = ${ws}::uuid and w.key = ${c.key} and w.archived_at is null and i.key = any(${fresh}::text[])`.execute(tx)).rows);
      if (held.length > 0) keyTaken.push(id);
    }
    // every sample of the workflow; `shown` is whether the export lists it (its transition is in the published graph)
    const samples = await withRole(tx, 'wb_app', async () => (await sql<{ id: string; name: string; k: string | null; shown: boolean }>`select s.id, s.name, case when jsonb_typeof(s.actor->'configKey') = 'string' then s.actor->>'configKey' end as k, exists (select 1 from public.transitions t where t.workspace_id = s.workspace_id and t.version_id = w.published_version_id and t.key = s.transition_key) as shown from public.workflow_test_samples s join public.workflows w on w.id = s.workflow_id and w.workspace_id = s.workspace_id where s.workspace_id = ${ws}::uuid and w.key = ${c.key} and w.archived_at is null order by s.name, s.id`.execute(tx)).rows);
    // the names after the apply, hidden samples counted: the samples the apply removes give up their names, the changed and added ones bring theirs. A name held twice is refused (the unique index would refuse it late)
    const was = current.workflows[c.key]?.samples ?? {};
    const keyOfId = assignSampleKeys(samples.filter((r) => r.shown).map((r) => ({ id: r.id, name: r.name, key: storedSampleKey({ configKey: r.k }) })));
    const idOfKey = new Map([...keyOfId].map(([i, k]) => [k, i]));
    const after = new Map(samples.map((r) => [r.id, r.name]));
    for (const k of parts.samples.remove) after.delete(idOfKey.get(k) ?? '');
    for (const x of parts.samples.change) {
      const i = idOfKey.get(x.key);
      if (i !== undefined) after.set(i, x.name);
    }
    const finalNames = [...after.values(), ...parts.samples.add.map((x) => x.name)];
    if (new Set(finalNames).size !== finalNames.length) taken.push(id);
    // a new sample, or a changed one (the apply stamps its key), whose key a stored sample the files do not show already holds (its transition is not in the published graph, so the export does not list it)
    const shownKeys = new Set(Object.keys(was));
    const keys = new Set(parts.samples.add.map((x) => x.key));
    const stamped = new Set(parts.samples.change.map((x) => x.key));
    if (samples.some((r) => r.k !== null && ((keys.has(r.k) && !shownKeys.has(r.k)) || (stamped.has(r.k) && !r.shown)))) sampleKeyTaken.push(id);
    if (samples.length + parts.samples.add.length - parts.samples.remove.length > WORKFLOW_SAMPLES_MAX) over.push(id);
  }
  for (const c of changes) {
    if (c.kind !== 'workflow' || c.op === 'remove' || c.op === 'rename') continue;
    const inv = workflowParts(current, desired, c.key).invokers;
    const types = [...new Set(inv.add.concat(inv.change).filter((i) => i.kind === 'event').map((i) => String(i.config.eventType)))];
    if (types.length === 0) continue;
    const have = await withRole(tx, 'wb_app', async () => (await sql<{ key: string }>`select key from public.event_types where workspace_id = ${ws}::uuid and key = any(${types}::text[])`.execute(tx)).rows);
    if (have.length !== types.length) noEvent.push(`workflow:${c.key}`);
  }
  const refuse = (reason: string, objects: string[], message: string): void => {
    if (objects.length > 0) throw new PlatformError('conflict', message, { reason, objects: objects.sort() });
  };
  refuse('workflow_invoker_key_unstored', unstored, 'An invoker of the workspace has no stored key, so the package cannot change or remove it');
  refuse('workflow_invoker_key_taken', keyTaken, 'An invoker of the package has the key of an invoker the files do not show');
  refuse('workflow_invoker_event_type', noEvent, 'An invoker of the package names an event type the workspace does not have');
  refuse('workflow_sample_key_taken', sampleKeyTaken, 'A sample of the package has the key of a sample the files do not show');
  refuse('workflow_sample_name_taken', taken, 'A sample of the package has the name of a sample the files do not show');
  refuse('workflow_sample_quota', over, 'The package would give a workflow more samples than it may keep');
}
