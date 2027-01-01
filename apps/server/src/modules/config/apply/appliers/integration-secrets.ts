import type { Change, PackageModel, SecretRef } from '@wb/config-format';
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import { clientIdSecretName } from '../../../integrations/connectors.service';
import { originChanged } from '../../../inflow/connections/connections.service';
import { writeAuditEntry } from '../../../workspace/audit.service';
import type { NamedSecretTarget } from '../../secrets/named-secrets.service';
import type { ApplyEnv } from '../kind-applier';
import { asApp } from './util';

/** What a connector or an inflow connection holds as its credential: nothing, an own (unnamed) secret, or a link to a named secret. */
export interface LinkState {
  held: boolean;
  name: string | null;
}

/** The named secret a connector's oauth2 `authConfig.clientId` links to (`{secret: NAME}`), if it does. */
export const clientIdLinkOf = (m: PackageModel, key: string): string | undefined => clientIdSecretName(m.connectors[key]?.connector.authConfig['clientId']) ?? undefined;

/** The name a file links to (`{secret: NAME}`), if it has one. */
export const wantedName = (ref: SecretRef | undefined): string | undefined => (ref === undefined ? undefined : ref.secret);

/**
 * The credential state of a connector or an inflow connection, read as `wb_app` (the secret itself is never read). NOTE: not row-locked; the apply's
 * workspace advisory lock serialises applies, but a builder edit of the same row can still interleave (follow-up: `for update` once `wb_app` is known to hold it).
 */
export async function linkState(env: ApplyEnv, target: NamedSecretTarget): Promise<LinkState> {
  const ws = env.ctx.workspaceId;
  const r = await asApp(env, async () =>
    'connectorId' in target
      ? sql<{ held: boolean; name: string | null }>`select coalesce(has_secret, false) as held, secret_name as name from public.connectors where workspace_id = ${ws}::uuid and id = ${target.connectorId}::uuid`.execute(env.tx)
      : sql<{ held: boolean; name: string | null }>`select secret_id is not null as held, secret_name as name from public.inflow_connections where workspace_id = ${ws}::uuid and id = ${target.inflowConnectionId}::uuid`.execute(env.tx),
  );
  const row = r.rows[0];
  if (!row) throw new PlatformError('not_found', 'Not found');
  return { held: row.held, name: row.name };
}

/**
 * Points the target at the named secret the file links, when it is not linked to it already (an update that cleared the link, because the origin
 * or the auth changed, links it again). NEVER replaces an own secret (the preflight refuses that before anything is written; this is the backstop)
 * and never unlinks. Audited with the NAME only. The value of a secret is never read, written or returned here.
 */
export async function linkWanted(env: ApplyEnv, target: NamedSecretTarget, want: string | undefined, keepOwn = false): Promise<void> {
  if (want === undefined) return;
  const have = await linkState(env, target);
  if (have.name === want) return;
  if (have.held && have.name === null) {
    // an own secret exported under its fallback name: the file did not change the link, so it stays as it is (the preflight refused any change that would clear it)
    if (keepOwn) return;
    throw new PlatformError('conflict', 'The target holds a secret of its own that a link would replace', { reason: 'secret_would_replace_own' });
  }
  await asApp(env, async () => {
    await env.svc.namedSecrets.linkInTx(env.tx, env.ctx.workspaceId, target, want);
    const [targetType, targetId] = 'connectorId' in target ? (['connector', target.connectorId] as const) : (['inflow_connection', target.inflowConnectionId] as const);
    await writeAuditEntry(env.tx, env.ctx, { action: 'config.secret.linked', targetType, targetId, data: { name: want, via: 'config_apply', ...env.via } });
  });
}

const CONNECTOR_BOUND = /^(baseUrl|authType|authConfig)(\.|$)/;

/**
 * Whether the change touches what the stored credential is bound to, so the service clears it: a connector's origin, auth scheme or auth config; an
 * inflow connection's connector, or the origins its secret goes to (`originChanged`, the service's own rule: a name or another config field keeps it).
 */
export function bindingChanged(c: Change, kind: 'connector' | 'inflow', current: PackageModel, desired: PackageModel): boolean {
  if (kind === 'connector') return (c.fields ?? []).some((f) => CONNECTOR_BOUND.test(f.path));
  const a = current.inflows[c.key]?.connection;
  const b = desired.inflows[c.key]?.connection;
  if (!a || !b) return false;
  return a.connector !== b.connector || originChanged(a.config, b.config);
}

/**
 * Whether a change must link a secret: the file names one and it is new, differs from the current link, or the change touches what the stored
 * credential is bound to (it is cleared then, so it is linked again). Nothing is linked when the file is unchanged in this respect (an own secret
 * exported under its fallback name stays as it is).
 */
export function linkNeeded(c: Change, kind: 'connector' | 'inflow', current: PackageModel, desired: PackageModel): boolean {
  const cur = kind === 'connector' ? current.connectors[c.key]?.connector.secret : current.inflows[c.key]?.connection.secret;
  const des = kind === 'connector' ? desired.connectors[c.key]?.connector.secret : desired.inflows[c.key]?.connection.secret;
  if (des === undefined || c.op === 'remove' || c.op === 'rename') return false;
  if (c.op === 'add') return true;
  if (!isDeepStrictEqual(cur, des)) return true;
  return cur !== undefined && bindingChanged(c, kind, current, desired);
}
