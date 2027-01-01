import { NAME_RE, type ConnectorBundle, ConnectorFile, InflowBundle, InflowConnectionFile, InflowMappingFile, InflowSyncFile, OperationFile } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { mapFnRefs, sensitiveIn } from '../../engine/engine.service';
import { toOperation } from '../../integrations/integrations.repo';
import { bindingTableKey, byText, cleanse, fit, refusal, scrub, scrubText, upperName, type Live, type Omitted } from './export-common';
import { slugKey } from './export-views';
import type { IdKeys } from './id-keys';

type Json = Record<string, unknown>;

export interface IntegrationsExport {
  connectors: Record<string, ConnectorBundle>;
  inflows: Record<string, InflowBundle>;
  /** sync id to inflow key, for the syncs that are in the package (an `inflow_event` invoker names its sync this way) */
  syncKeys: Map<string, string>;
  /** inflow key to the ids of its sync and connection (what an apply updates; ids never leave the server) */
  inflowIds: Map<string, { syncId: string; connectionId: string }>;
  /** syncs on an archived table, and connections no sync uses (the format holds a connection only inside an inflow) */
  omitted: Omitted[];
}

/** A key that is unique among `taken`: `crm`, then `crm-2`, `crm-3`. */
function unique(key: string, taken: Set<string>): string {
  let k = key;
  for (let n = 2; taken.has(k); n++) k = `${key}-${n}`.slice(-64);
  taken.add(k);
  return k;
}

/**
 * Secret names. A secret leaves as a name only: the name linked to it in the workspace, exactly as stored (the format holds names of
 * `NAME_RE` only; any other is refused naming the object key), else a fallback `<KEY>_SECRET`. A fallback is unique against EVERY name in
 * `config_secret_names` (linked or not: on apply it would bind to that secret) and against every other fallback, and is made once per owner.
 */
class SecretNames {
  readonly #taken: Set<string>;
  constructor(existing: Iterable<string>) {
    this.#taken = new Set(existing);
  }
  linked(name: string, what: string): string {
    if (!NAME_RE.test(name)) throw refusal('a secret name the package format cannot hold (names are upper case letters, digits and _)', what, []);
    return name;
  }
  fallback(candidate: string): string {
    const base = upperName(candidate);
    let name = base;
    for (let n = 2; this.#taken.has(name); n++) name = `${base.slice(0, 60)}_${n}`;
    this.#taken.add(name);
    return name;
  }
}

/** Two syncs, two connections or two invokers without a stored key are told apart by what they hold, never by their ids (which differ between environments). */
const byContent = (a: { name: string; content: string }, b: { name: string; content: string }): number => byText(a.name, b.name) || byText(a.content, b.content);

/** What dropping would change the meaning of: a value that is an id, an email address or a phone number is refused (path only). */
function refuseSensitive(value: unknown, what: string, at: string): void {
  const paths = sensitiveIn(value, { personal: true }).map((p) => `${at}${p.length > 0 ? `.${p.join('.')}` : ''}`);
  if (paths.length > 0) throw refusal('an id or personal value that cannot be left out without changing what it does', what, paths);
}

/**
 * The names a filter or parameter of a sync refers to a mapped column by: the source field (`$.pan` or `pan`) and the column key. A filter is
 * JsonLogic over the incoming record (`{var: 'pan'}`) and a parameter is free-form, so any `var` name, key or string that is one of these names
 * is a reference to the column.
 */
function refersTo(value: unknown, names: ReadonlySet<string>, at: string, out: string[]): void {
  const bare = (x: string): string => x.replace(/^\$\.?/, '');
  if (typeof value === 'string') {
    if (names.has(bare(value))) out.push(at);
  } else if (Array.isArray(value)) value.forEach((x, i) => refersTo(x, names, `${at}.${i}`, out));
  else if (value !== null && typeof value === 'object') {
    for (const [k, x] of Object.entries(value)) {
      if (names.has(bare(k))) out.push(`${at}.<key>`);
      refersTo(x, names, `${at}.${k === 'var' ? 'var' : '<key>'}`, out);
    }
  }
}

/**
 * Connectors with their operations, and inflows (connection, sync, mapping) by sync key. Free-form bags are scrubbed: a credential-looking value
 * becomes a `${NAME}` placeholder (the format's own secret scan has the last word, see `cleanse`), and the secret itself appears only as
 * `{secret: NAME}`. The secret is never read. A sync into an archived table is left out (and listed in `omitted`, as is a connection no sync uses; a connection shared by several syncs is written in each inflow, the format having no place of its own for it), and a mapped column that is gone is dropped from the
 * mapping. Keys: every stored key is reserved first; a legacy row without one gets a slug of its name, in an order that does not depend on ids.
 */
export async function exportIntegrations(tx: Transaction<DB>, ws: string, ik: IdKeys, live: Live): Promise<IntegrationsExport> {
  const out: IntegrationsExport = { connectors: {}, inflows: {}, syncKeys: new Map(), inflowIds: new Map(), omitted: [] };

  const connectors = (
    await sql<{
      id: string; key: string; name: string; description: string | null; base_url: string; auth_type: string; auth_config: Json;
      default_headers: Record<string, string>; timeout_ms: number; enabled: boolean; has_secret: boolean | null; secret_name: string | null;
    }>`
      select id, key, name, description, base_url, auth_type, auth_config, default_headers, timeout_ms, enabled, has_secret, secret_name
        from public.connectors where workspace_id = ${ws}::uuid order by key`.execute(tx)
  ).rows;
  const connectionRows = (
    await sql<{ id: string; key: string | null; connector_key: string; name: string; config: Json; has_secret: boolean; secret_name: string | null }>`
      select id, key, connector_key, name, config, secret_id is not null as has_secret, secret_name
        from public.inflow_connections where workspace_id = ${ws}::uuid`.execute(tx)
  ).rows;
  const connections = new Map(connectionRows.map((x) => [x.id, x]));

  const names = new SecretNames((await sql<{ name: string }>`select name from public.config_secret_names where workspace_id = ${ws}::uuid`.execute(tx)).rows.map((r) => r.name));
  const connectorSecret = new Map<string, string>();
  for (const c of connectors) if (c.has_secret === true) connectorSecret.set(c.id, c.secret_name !== null ? names.linked(c.secret_name, `connector ${c.key}`) : names.fallback(`${c.key}_SECRET`));
  // one stable name per connection, whatever number of syncs share it
  const connectionSecret = new Map<string, string>();
  for (const c of [...connectionRows].sort((a, b) => byText(a.key ?? '', b.key ?? '') || byText(a.name, b.name) || byText(JSON.stringify(a.config), JSON.stringify(b.config)))) {
    if (c.has_secret) connectionSecret.set(c.id, c.secret_name !== null ? names.linked(c.secret_name, `inflow connection ${c.key ?? slugKey(c.name)}`) : names.fallback(`${c.key ?? slugKey(c.name)}_SECRET`));
  }

  for (const c of connectors) {
    const operations: Record<string, OperationFile> = {};
    const ops = await tx.selectFrom('connector_operations').selectAll().where('workspace_id', '=', ws).where('connector_id', '=', c.id).orderBy('key').execute();
    for (const row of ops) {
      const o = toOperation(row);
      const base = `${c.key}_${o.key}`;
      operations[o.key] = cleanse<OperationFile>(
        'operation',
        [c.key, o.key],
        fit<OperationFile>(
          'operation',
          {
            key: o.key,
            name: o.name,
            description: o.description,
            method: o.method,
            path: scrubText(o.path, `${base}_path`),
            query: scrub(o.query, `${base}_query`),
            headers: scrub(o.headers, `${base}_headers`, { headers: true }),
            body: scrub(o.body, `${base}_body`),
            inputs: o.inputs,
            outputMapping: o.outputMapping,
            outputSchema: o.outputSchema,
            successCondition: o.successCondition,
            errorMessage: o.errorMessage,
            readOnly: o.readOnly,
            idempotent: o.idempotent,
          },
          `operation ${c.key}.${o.key}`,
        ),
        base,
        `operation ${c.key}.${o.key}`,
      );
    }
    out.connectors[c.key] = {
      connector: cleanse<ConnectorFile>(
        'connector',
        [c.key],
        fit<ConnectorFile>(
          'connector',
          {
            key: c.key,
            name: c.name,
            description: c.description,
            baseUrl: scrubText(c.base_url, `${c.key}_base_url`),
            authType: c.auth_type,
            authConfig: scrub(c.auth_config, `${c.key}_auth`),
            defaultHeaders: scrub(c.default_headers, `${c.key}_header`, { headers: true }),
            timeoutMs: c.timeout_ms,
            // only a switched-off connector says so: a file without the key means on, and every existing export stays as it was
            ...(c.enabled ? {} : { enabled: false }),
            ...(connectorSecret.has(c.id) ? { secret: { secret: connectorSecret.get(c.id)! } } : {}),
          },
          `connector ${c.key}`,
        ),
        c.key,
        `connector ${c.key}`,
      ),
      operations,
    };
  }

  const syncs = (
    await sql<{
      id: string; key: string | null; name: string; connection_id: string; table_id: string; stream: string; params: Json; filters: unknown; trigger: string;
      schedule_cron: string | null; upsert_key_column_id: string | null; mode: string; cursor_field: string | null; on_delete: string; enabled: boolean;
      as_of: string | null; require_approval: boolean; webhook_signature: unknown; mapping: { source: string; columnId: string; matchBy?: { columnId: string }; transform?: unknown }[];
    }>`
      select id, key, name, connection_id, table_id, stream, params, filters, trigger, schedule_cron, upsert_key_column_id, mode, cursor_field, on_delete,
             enabled, as_of, require_approval, webhook_signature, mapping
        from public.inflow_syncs where workspace_id = ${ws}::uuid`.execute(tx)
  ).rows;
  // keys: the stored ones first (a legacy row never takes one), then the legacy rows by name and content, never by id
  const taken = new Set<string>();
  const keyOf = new Map<string, string>();
  const content = (s: (typeof syncs)[number]): { name: string; content: string } => ({
    name: s.name,
    content: JSON.stringify([s.stream, s.params, s.filters, s.trigger, s.schedule_cron, s.mode, s.cursor_field, s.on_delete, s.enabled, live.tables.get(s.table_id) ?? null, connections.get(s.connection_id)?.name ?? null, mappingSignature(Array.isArray(s.mapping) ? s.mapping : [], live.columns)]),
  });
  for (const s of syncs.filter((x) => x.key !== null).sort((a, b) => byText(a.key!, b.key!))) keyOf.set(s.id, unique(s.key!, taken));
  for (const s of syncs.filter((x) => x.key === null).sort((a, b) => byContent(content(a), content(b)))) keyOf.set(s.id, unique(slugKey(s.name), taken));
  const ordered = [...syncs].sort((a, b) => byText(keyOf.get(a.id)!, keyOf.get(b.id)!));

  for (const s of ordered) {
    const table = live.tables.get(s.table_id);
    const conn = connections.get(s.connection_id);
    const key = keyOf.get(s.id)!;
    if (table === undefined || conn === undefined) {
      if (table === undefined) out.omitted.push({ kind: 'inflow', key, reason: 'table_archived' });
      continue;
    }
    out.syncKeys.set(s.id, key);
    out.inflowIds.set(key, { syncId: s.id, connectionId: s.connection_id });

    const mapping: InflowMappingFile['mapping'] = [];
    for (const m of Array.isArray(s.mapping) ? s.mapping : []) {
      const column = live.columns.get(m.columnId);
      if (column === undefined || column.table !== table) continue;
      const transform = m.transform === undefined ? undefined : mapFnRefs(m.transform, (id) => ik.maybeFunction(id) ?? '', bindingTableKey(live));
      if (transform !== undefined && JSON.stringify(transform).includes('"functionId":""')) continue; // a function that is gone: nothing to call
      const matchBy = matchKeyOf(m, live.columns);
      mapping.push({ source: m.source, column: column.key, ...(matchBy !== undefined ? { matchBy } : {}), ...(transform !== undefined ? { transform: transform as never } : {}) });
    }
    mapping.sort((a, b) => byText(a.column, b.column) || byText(a.source, b.source)); // the renderer writes them in this order
    const upsert = s.upsert_key_column_id === null ? undefined : live.columns.get(s.upsert_key_column_id);
    // a filter that is an id or personal value cannot be left out (the sync would take in more than it does), nor can a stream parameter
    refuseSensitive(s.filters, `inflow ${key} filters`, 'filters');
    refuseSensitive(s.params, `inflow ${key} params`, 'params');
    // nor one on a column the rows export drops (a mask, a restricted level, a personal type): the value would be written under another name
    const dropped = new Set<string>();
    for (const m of Array.isArray(s.mapping) ? s.mapping : []) {
      const c = live.columns.get(m.columnId);
      if (c !== undefined && c.never) for (const n of [m.source.replace(/^\$\.?/, ''), c.key]) dropped.add(n);
    }
    if (dropped.size > 0) {
      for (const [part, value] of [['filters', s.filters], ['params', s.params]] as const) {
        const paths: string[] = [];
        refersTo(value, dropped, part, paths);
        if (paths.length > 0) throw refusal('a filter or parameter on a column the rows export drops cannot be left out without changing what it does', `inflow ${key} ${part}`, paths);
      }
    }
    out.inflows[key] = {
      connection: cleanse<InflowConnectionFile>(
        'inflow-connection',
        [key],
        fit<InflowConnectionFile>(
          'inflow-connection',
          {
            connector: conn.connector_key,
            name: conn.name,
            config: scrub(conn.config, `${key}_conn`),
            ...(connectionSecret.has(conn.id) ? { secret: { secret: connectionSecret.get(conn.id)! } } : {}),
          },
          `inflow ${key} connection`,
        ),
        `${key}_conn`,
        `inflow ${key} connection`,
      ),
      sync: cleanse<InflowSyncFile>(
        'inflow-sync',
        [key],
        fit<InflowSyncFile>(
          'inflow-sync',
          {
            key,
            name: s.name,
            table,
            stream: s.stream,
            params: scrub(s.params, `${key}_param`),
            filters: s.filters,
            trigger: s.trigger,
            scheduleCron: s.schedule_cron,
            upsertKey: upsert !== undefined && upsert.table === table ? upsert.key : null,
            mode: s.mode,
            cursorField: s.cursor_field,
            onDelete: s.on_delete,
            enabled: s.enabled,
            ...(s.as_of !== null ? { asOf: s.as_of } : {}),
            ...(s.require_approval ? { requireApproval: true } : {}),
            ...(s.webhook_signature !== null ? { webhookSignature: s.webhook_signature } : {}),
          },
          `inflow ${key} sync`,
        ),
        `${key}_sync`,
        `inflow ${key} sync`,
      ),
      mapping: fit<InflowMappingFile>('inflow-mapping', { mapping }, `inflow ${key} mapping`),
    };
  }
  // a connection no sync uses has no place in the package (the format holds a connection only inside an inflow, as its connection.yaml)
  const used = new Set(syncs.map((x) => x.connection_id));
  const connKeys = new Set<string>();
  for (const c of [...connectionRows].filter((x) => !used.has(x.id)).sort((a, b) => byText(a.key ?? slugKey(a.name), b.key ?? slugKey(b.name)) || byText(JSON.stringify(a.config), JSON.stringify(b.config)))) {
    out.omitted.push({ kind: 'connection', key: unique(c.key ?? slugKey(c.name), connKeys), reason: 'no_sync' });
  }
  return out;
}

type MappedField = { source: string; columnId: string; matchBy?: { columnId: string } };

/** The key of a mapping row's `matchBy` column (undefined without one, or when that column is gone). */
export function matchKeyOf(m: MappedField, columns: ReadonlyMap<string, { key: string }>): string | undefined {
  return m.matchBy === undefined ? undefined : columns.get(m.matchBy.columnId)?.key;
}

/** What tells two legacy syncs apart in the export's key order: each row's source, column key and match column key. */
export function mappingSignature(mapping: readonly MappedField[], columns: ReadonlyMap<string, { key: string }>): [string, string | null, string | null][] {
  return mapping.map((m) => [m.source, columns.get(m.columnId)?.key ?? null, m.matchBy ? (columns.get(m.matchBy.columnId)?.key ?? null) : null]);
}
