import type { Change, PackageModel } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { withRole } from '../../tables/ddl/ddl-executor';
import { isDeepStrictEqual } from 'node:util';
import { validateBaseUrl } from '../../integrations/connectors.service';
import { bindingChanged, clientIdLinkOf, linkNeeded } from './appliers/integration-secrets';

const PLACEHOLDER = /\$\{[^}]*\}/;

/**
 * A REST inflow connection is exported with its `auth` kind as a placeholder (the export scrubs the word as a credential key) and cannot be applied
 * back: refused by code, with the inflow keys only (never a value). KNOWN REFUSAL until the human decides whether an auth kind or an OAuth client
 * id is a credential (the config-format scan and the export scrub are unchanged); the round trip of a REST connection is for 16c-2. Read only, pure.
 */
export function assertNoRestAuthPlaceholder(desired: PackageModel): void {
  const keys = Object.entries(desired.inflows)
    .filter(([, b]) => typeof b.connection.config.auth === 'string' && PLACEHOLDER.test(b.connection.config.auth))
    .map(([k]) => k)
    .sort();
  if (keys.length > 0) throw new PlatformError('invalid_config', 'A REST inflow connection holds a placeholder for its auth kind, which an apply does not take yet', { reason: 'inflow_rest_auth_unsupported', inflows: keys });
}

/**
 * What the workspace holds that would refuse an integrations change half way, found before anything is written (and again under the apply's lock):
 * - a change to a pack (Payments or vendor) connector, whatever it is (`connector_managed_by_payments`, the connector keys only): the connector service
 *   refuses setting, clearing, patching and creating them, so a config apply may not reach them either (an unchanged one is no change and passes);
 * - a connection that several syncs share, changed through one of them (`inflow_connection_shared`, the inflow keys only): the export writes the
 *   connection into each inflow, so one change would silently change the others and the next apply would flip it back (syncs the export leaves out,
 *   such as one on an archived table, count too: only their number is read);
 * - a new inflow whose key a connection of the workspace already holds (`inflow_connection_key_taken`, the key only; a builder connection with no sync);
 * - a stored base URL of a connector that no longer parses, when the connector holds a secret (`connector_base_url_unparsable`, the object id only):
 *   any patch would clear the secret;
 * - a link to a secret not set in the workspace (`secret_missing`, the name only);
 * - a change that would clear a secret the target holds of its own (exported under a fallback name no secret has: `secret_name_required`, the object id
 *   only), and a link over such a secret (`secret_would_replace_own`, the object id only).
 * Read only; reads only whether a secret is held, never a value (nor the id of one).
 */
export async function assertIntegrationsPreflight(
  tx: Transaction<DB>,
  ws: string,
  changes: readonly Change[],
  current: PackageModel,
  desired: PackageModel,
  inflowConnections: ReadonlyMap<string, { syncId: string; connectionId: string }>,
): Promise<void> {
  const mine = changes.filter((c) => (c.kind === 'connector' || c.kind === 'inflow') && c.op !== 'remove' && c.op !== 'rename');
  if (mine.length === 0) return;
  const packs = await withRole(tx, 'wb_app', async () => {
    const out: string[] = [];
    for (const c of mine) {
      if (c.kind !== 'connector' || c.op === 'add') continue;
      const r = await sql`select 1 from public.connectors c where c.workspace_id = ${ws}::uuid and c.key = ${c.key}
        and (exists (select 1 from public.payment_connectors p where p.workspace_id = c.workspace_id and p.connector_id = c.id)
          or exists (select 1 from public.vendor_connectors v where v.workspace_id = c.workspace_id and v.connector_id = c.id))`.execute(tx);
      if (r.rows.length > 0) out.push(c.key);
    }
    return out;
  });
  if (packs.length > 0) throw new PlatformError('conflict', 'A connector managed by Payments cannot be changed by a config apply', { reason: 'connector_managed_by_payments', connectors: packs.sort() });
  const sharing = new Map<string, string[]>();
  for (const [k, v] of inflowConnections) sharing.set(v.connectionId, [...(sharing.get(v.connectionId) ?? []), k]);
  const shared = new Set<string>();
  let hidden = 0;
  for (const c of mine) {
    if (c.kind !== 'inflow' || c.op === 'add') continue;
    const conn = inflowConnections.get(c.key)?.connectionId;
    const group = conn === undefined ? undefined : sharing.get(conn);
    if (!group || !(c.fields ?? []).some((f) => f.path === 'connection' || f.path.startsWith('connection.'))) continue;
    // the syncs the export leaves out (archived table) share the connection too: counted, never named
    const all = await withRole(tx, 'wb_app', async () => Number((await sql<{ n: string }>`select count(*) as n from public.inflow_syncs where workspace_id = ${ws}::uuid and connection_id = ${conn}::uuid`.execute(tx)).rows[0]?.n ?? 0));
    if (group.length > 1 || all > 1) {
      for (const k of group) shared.add(k);
      hidden = Math.max(hidden, all - group.length);
    }
  }
  if (shared.size > 0) throw new PlatformError('invalid_definition', 'A connection that several syncs share is changed through one of them', { reason: 'inflow_connection_shared', inflows: [...shared].sort(), ...(hidden ? { hiddenSyncs: hidden } : {}) });

  const wanted: { id: string; name: string; kind: 'connector' | 'inflow'; key: string; unchanged: boolean; bound: boolean }[] = [];
  for (const c of mine) {
    const kind = c.kind as 'connector' | 'inflow';
    const want = kind === 'connector' ? desired.connectors[c.key]?.connector.secret : desired.inflows[c.key]?.connection.secret;
    const cur = kind === 'connector' ? current.connectors[c.key]?.connector.secret : current.inflows[c.key]?.connection.secret;
    if (linkNeeded(c, kind, current, desired)) wanted.push({ id: c.id, name: want!.secret, kind, key: c.key, unchanged: isDeepStrictEqual(cur, want), bound: bindingChanged(c, kind, current, desired) });
  }
  await withRole(tx, 'wb_app', async () => {
    const taken: string[] = [];
    for (const c of mine) {
      if (c.kind !== 'inflow' || c.op !== 'add') continue;
      const r = await sql`select 1 from public.inflow_connections where workspace_id = ${ws}::uuid and key = ${c.key}`.execute(tx);
      if (r.rows.length > 0) taken.push(c.key);
    }
    if (taken.length > 0) throw new PlatformError('conflict', 'A connection of the workspace already holds the key of a new inflow', { reason: 'inflow_connection_key_taken', keys: taken.sort() });
    const unparsable: string[] = [];
    for (const c of mine) {
      if (c.kind !== 'connector' || c.op === 'add' || !(c.fields ?? []).some((f) => f.path !== 'operations' && !f.path.startsWith('operations.') && f.path !== 'secret' && !f.path.startsWith('secret.'))) continue;
      const r = await sql<{ base_url: string; held: boolean }>`select base_url, coalesce(has_secret, false) as held from public.connectors where workspace_id = ${ws}::uuid and key = ${c.key}`.execute(tx);
      const row = r.rows[0];
      if (!row?.held) continue;
      try {
        validateBaseUrl(row.base_url);
      } catch {
        unparsable.push(c.id);
      }
    }
    if (unparsable.length > 0) throw new PlatformError('conflict', 'A connector holds a secret and a stored base URL that cannot be read, so a change would clear it', { reason: 'connector_base_url_unparsable', objects: unparsable.sort() });
    // an oauth2 connector's `clientId` may link to a named secret: it is read at the call, so the name must be set (no row is linked)
    const clientLinks = mine.flatMap((c) => (c.kind === 'connector' && clientIdLinkOf(desired, c.key) !== undefined ? [{ id: c.id, name: clientIdLinkOf(desired, c.key)! }] : []));
    if (wanted.length === 0 && clientLinks.length === 0) return;
    const needName: string[] = [];
    const own: string[] = [];
    for (const w of wanted) {
      const ids = w.kind === 'inflow' ? inflowConnections.get(w.key) : undefined;
      if (w.kind === 'inflow' && !ids) continue;
      const r =
        w.kind === 'connector'
          ? await sql<{ held: boolean; name: string | null }>`select coalesce(has_secret, false) as held, secret_name as name from public.connectors where workspace_id = ${ws}::uuid and key = ${w.key}`.execute(tx)
          : await sql<{ held: boolean; name: string | null }>`select secret_id is not null as held, secret_name as name from public.inflow_connections where workspace_id = ${ws}::uuid and id = ${ids!.connectionId}::uuid`.execute(tx);
      if (!r.rows[0]?.held || r.rows[0].name !== null) continue;
      (w.unchanged && w.bound ? needName : own).push(w.id);
    }
    if (needName.length > 0) throw new PlatformError('conflict', 'The change would clear a secret the object holds of its own, and the file names none to link', { reason: 'secret_name_required', objects: needName.sort() });
    if (own.length > 0) throw new PlatformError('conflict', 'A link would replace a secret the object holds of its own', { reason: 'secret_would_replace_own', objects: own.sort() });
    const links = [...wanted.map((w) => ({ id: w.id, name: w.name })), ...clientLinks];
    const names = [...new Set(links.map((w) => w.name))];
    const have = new Set((await sql<{ name: string }>`select name from public.config_secret_names where workspace_id = ${ws}::uuid and name = any(${names}::text[])`.execute(tx)).rows.map((r) => r.name));
    const missing = links.filter((w) => !have.has(w.name));
    if (missing.length > 0) {
      throw new PlatformError('invalid_definition', 'A secret the package links is not set in this workspace', { reason: 'secret_missing', names: [...new Set(missing.map((m) => m.name))].sort(), objects: missing.map((m) => m.id).sort() });
    }
  });
}
