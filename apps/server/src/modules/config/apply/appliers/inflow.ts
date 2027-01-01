import { isDeepStrictEqual } from 'node:util';
import type { Change, InflowBundle } from '@wb/config-format';
import type { InflowConnectionInput, InflowSyncInput, SyncMapping } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { mapFnRefs } from '../../../engine/engine.service';
import type { ApplyEnv, KindApplier } from '../kind-applier';
import { differing } from './connector';
import { linkNeeded, linkWanted, wantedName } from './integration-secrets';
import { asApp, same } from './util';

const unmet = (reason: string): PlatformError => new PlatformError('conflict', 'The workspace does not hold what this inflow change needs', { reason });

type SyncFields = Omit<InflowSyncInput, 'connectionId' | 'resetCursor'>;

/** The id of the `matchBy` column: a column of the table the mapped link column points at (read from the package's own table files). */
function matchColumnId(st: ApplyEnv['st'], table: string, column: string, matchKey: string): string {
  const linked = st.desired.tables[table]?.table.columns.find((c) => c.key === column)?.link?.table;
  if (linked === undefined) throw new PlatformError('invalid_config', 'matchBy is on a column that is not a link', { reason: 'match_by_not_link', table, column });
  return st.columnId(linked, matchKey);
}

/**
 * The stored fields of a sync from the files: the target column of each mapped field and the upsert key by id, the function a transform calls
 * (the tables its bindings name stay keys, as the runtime resolves them by key) by id with no pin (the sync's own save pins the published version), a rule or an expression as written.
 */
export function syncFields(b: InflowBundle, env: ApplyEnv): SyncFields {
  const { st } = env;
  const table = b.sync.table;
  const fnId = (k: string): string => {
    const id = st.ids.functions.get(k);
    if (id === undefined) throw new PlatformError('invalid_config', 'The package refers to an object the workspace does not have', { reason: 'unknown_reference', kind: 'function', key: k });
    return id;
  };
  const mapping = b.mapping.mapping.map((m): SyncMapping => ({
    source: m.source,
    columnId: st.columnId(table, m.column),
    ...(m.matchBy !== undefined ? { matchBy: { columnId: matchColumnId(st, table, m.column, m.matchBy) } } : {}),
    ...(m.transform !== undefined ? { transform: mapFnRefs(m.transform, fnId, (k) => {
      if (k !== '') st.tableId(k); // throws for a table the workspace lacks
      return k;
    }) as SyncMapping['transform'] } : {}),
  }));
  const s = b.sync;
  return {
    name: s.name,
    stream: s.stream,
    params: s.params,
    filters: s.filters,
    trigger: s.trigger,
    scheduleCron: s.scheduleCron,
    mapping,
    upsertKeyColumnId: s.upsertKey === null ? null : st.columnId(table, s.upsertKey),
    mode: s.mode,
    cursorField: s.cursorField,
    onDelete: s.onDelete,
    enabled: s.enabled,
    asOf: s.asOf ?? null,
    requireApproval: s.requireApproval ?? false,
    webhookSignature: s.webhookSignature ?? null,
  };
}

/** Which of the sync fields differ between two bundles, by the files' own values (a pinned version of a stored mapping is never compared). */
function changedSyncFields(cur: InflowBundle, des: InflowBundle): Set<string> {
  const out = new Set<string>();
  const a = cur.sync;
  const b = des.sync;
  const pairs: [string, unknown, unknown][] = [
    ['name', a.name, b.name], ['stream', a.stream, b.stream], ['params', a.params, b.params], ['filters', a.filters, b.filters], ['trigger', a.trigger, b.trigger],
    ['scheduleCron', a.scheduleCron, b.scheduleCron], ['upsertKeyColumnId', a.upsertKey, b.upsertKey], ['mode', a.mode, b.mode], ['cursorField', a.cursorField, b.cursorField],
    ['onDelete', a.onDelete, b.onDelete], ['enabled', a.enabled, b.enabled], ['asOf', a.asOf ?? null, b.asOf ?? null], ['requireApproval', a.requireApproval ?? false, b.requireApproval ?? false],
    ['webhookSignature', a.webhookSignature ?? null, b.webhookSignature ?? null], ['mapping', cur.mapping.mapping, des.mapping.mapping],
  ];
  for (const [k, x, y] of pairs) if (!same(x, y)) out.add(k);
  return out;
}

/**
 * Inflows: the connection, the sync and the mapping of one source (the file key is the key of the sync, and of the connection made for it). They
 * are written after the live changes of the pass (a step queued with the others): the sync needs its table, its columns and the functions and rules
 * its mapping calls, and a new function or rule of the same package is published by then. A new inflow creates its connection, links the secret the
 * file names (a link to a secret already set), then creates its sync; a changed one updates the connection and the sync with the fields that
 * differ (the key of a sync made in the builder is stored on the way). The sync's own save runs all its checks (quota, mapping types, upsert
 * key, the approval rules). No webhook secret is made: a webhook sync is put in the pass's `webhooks` list (`secretSet: false`; the list is filled but NOT
 * returned or stored yet, so a CLI user does not get the URL: open question Q2) and it refuses every delivery until a person rotates its secret. A
 * schedule is the sync's `next_run_at` column, written in the transaction: nothing is queued after the commit. Open question Q6 (who invokes, and
 * whether dev/QA should run) applies to schedule syncs too: an enabled `schedule` sync starts pulling right after an apply. A connection's `auth` kind is
 * exported as a placeholder for a REST connection and refused on apply (`inflow_rest_auth_unsupported`, a KNOWN REFUSAL until the human decides
 * whether it is a credential; see `ce-l2-notes.md`). A connection shared by several syncs is refused when changed (`inflow_connection_shared`).
 * Not applied, and refused before anything is written: a removal, a rename, a move to another table or another kind of connection, and a file
 * that drops the secret link of its connection.
 */
export const inflowApplier: KindApplier = {
  kind: 'inflow',
  unsupported(c, { current, desired }) {
    if (c.op === 'remove') return 'integration_removal_unsupported';
    if (c.op === 'rename') return 'inflow_rename';
    const d = desired.inflows[c.key];
    if (!d) return undefined;
    if (d.sync.key !== c.key) return 'integration_key_invalid';
    const cur = current.inflows[c.key];
    if (!cur) return undefined;
    if (cur.sync.table !== d.sync.table) return 'inflow_table_change';
    if (cur.connection.connector !== d.connection.connector) return 'inflow_connector_change';
    if (cur.connection.secret !== undefined && d.connection.secret === undefined) return 'secret_unlink_unsupported';
    return undefined;
  },
  async apply(change: Change, env) {
    env.st.defer(() => run(change, env));
  },
};

async function run(change: Change, env: ApplyEnv): Promise<void> {
  const { st, svc, tx, ctx } = env;
  const key = change.key;
  const des = st.desired.inflows[key];
  if (!des) throw unmet('inflow_missing');
  const cur = st.current.inflows[key];
  const connection: InflowConnectionInput = { connectorKey: des.connection.connector, name: des.connection.name, config: des.connection.config };
  const fields = syncFields(des, env);
  await asApp(env, async () => {
    const known = st.ids.inflows.get(key);
    if (change.op === 'add' || known === undefined || cur === undefined) {
      if (change.op !== 'add') throw unmet('inflow_unknown');
      const conn = await svc.inflowConnections.createInTx(tx, ctx, connection, key);
      await linkWanted(env, { inflowConnectionId: conn.id }, wantedName(des.connection.secret));
      const sync = await svc.inflowSyncs.createInTx(tx, ctx, st.tableId(des.sync.table), { ...fields, connectionId: conn.id }, key);
      st.ids.inflows.set(key, { syncId: sync.id, connectionId: conn.id });
      if (fields.trigger === 'webhook' && sync.webhookUrl) st.webhooks.push({ kind: 'inflow', key, url: sync.webhookUrl, status: 'new', secretSet: false });
      return;
    }
    const patchConnection = differing<{ name: string; config: Record<string, unknown> }>(
      { name: cur.connection.name, config: cur.connection.config },
      { name: connection.name, config: connection.config },
    );
    if (Object.keys(patchConnection).length > 0) await svc.inflowConnections.updateInTx(tx, ctx, known.connectionId, patchConnection);
    // the link the file names is made unconditionally (idempotent, as for a connector); an own secret exported under its fallback name is kept unless the change would clear it
    await linkWanted(env, { inflowConnectionId: known.connectionId }, wantedName(des.connection.secret), isDeepStrictEqual(cur.connection.secret, des.connection.secret) && !linkNeeded(change, 'inflow', st.current, st.desired));
    const changed = changedSyncFields(cur, des);
    const patch = Object.fromEntries(Object.entries(fields).filter(([k]) => changed.has(k))) as Partial<InflowSyncInput>;
    const sync = await svc.inflowSyncs.updateInTx(tx, ctx, known.syncId, patch, key);
    if (fields.trigger === 'webhook' && cur.sync.trigger !== 'webhook' && sync.webhookUrl) st.webhooks.push({ kind: 'inflow', key, url: sync.webhookUrl, status: 'changed', secretSet: false });
  });
}
