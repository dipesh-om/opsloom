import type { Change, ConnectorBundle } from '@wb/config-format';
import type { ConnectorInput, OperationInput } from '@wb/types';
import { isDeepStrictEqual } from 'node:util';
import { PlatformError } from '../../../../common/errors';
import type { ConnectorPatch } from '../../../integrations/connectors.service';
import type { OperationPatch } from '../../../integrations/operations.service';
import type { KindApplier } from '../kind-applier';
import { linkNeeded, linkWanted, wantedName } from './integration-secrets';
import { asApp, same } from './util';

const unmet = (reason: string): PlatformError => new PlatformError('conflict', 'The workspace does not hold what this connector change needs', { reason });

/** The connector input a file makes: every field of the file but its credential link. */
export function connectorInput(b: ConnectorBundle): ConnectorInput {
  const { secret: _secret, ...input } = b.connector;
  // a file is the whole state: one that says nothing about `enabled` means on (the plan shows that, see diff.ts)
  return { ...input, enabled: input.enabled ?? true };
}

/** The fields of `next` that differ from `cur` (all of `next`'s keys when there is no `cur`): what a patch carries. */
export function differing<T extends object>(cur: T | undefined, next: T, skip: readonly string[] = []): Partial<T> {
  const out: Partial<T> = {};
  for (const k of Object.keys(next) as (keyof T)[]) {
    if (skip.includes(k as string)) continue;
    if (cur === undefined || !same(cur[k], next[k])) out[k] = next[k];
  }
  return out;
}

/**
 * Connectors with their operations (the operations travel inside the connector's change: an operation is never a change of its own). A new
 * connector is created with its operations, a changed one is patched with the fields that differ (a changed origin or auth scheme clears the stored
 * secret, the service's own rule, and a link the file names is then made again) and its operations are created or patched. The credential is only
 * ever a `{secret: NAME}` link to a secret already set in the workspace (made after the connector and its operations are written, so a failure takes
 * the link with it). Not applied, and refused before anything is written: a removal (of a connector or of an operation), a rename (of a connector or of
 * an operation), and a file that drops a secret link (an unlink is a person's decision).
 */
export const connectorApplier: KindApplier = {
  kind: 'connector',
  unsupported(c, { current, desired }) {
    if (c.op === 'remove') return 'integration_removal_unsupported';
    if (c.op === 'rename') return 'connector_rename';
    if ((c.fields ?? []).some((f) => f.path.startsWith('renames.operation.'))) return 'operation_rename';
    const d = desired.connectors[c.key];
    if (!d) return undefined;
    if (d.connector.key !== c.key || Object.entries(d.operations).some(([k, o]) => o.key !== k)) return 'integration_key_invalid';
    const cur = current.connectors[c.key];
    if (cur && cur.connector.secret !== undefined && d.connector.secret === undefined) return 'secret_unlink_unsupported';
    if (cur && Object.keys(cur.operations).some((k) => !Object.hasOwn(d.operations, k))) return 'operation_removal_unsupported';
    return undefined;
  },
  async apply(change: Change, env) {
    const { st, svc, tx, ctx } = env;
    const key = change.key;
    const b = st.desired.connectors[key];
    if (!b) throw unmet('connector_missing');
    const cur = st.current.connectors[key];
    const input = connectorInput(b);
    await asApp(env, async () => {
      let id = st.ids.connectors.get(key);
      if (change.op === 'add' || id === undefined) {
        if (change.op !== 'add') throw unmet('connector_unknown');
        id = (await svc.connectors.createInTx(tx, ctx, input)).id;
        st.ids.connectors.set(key, id);
      } else {
        const patch = differing(cur ? connectorInput(cur) : undefined, input, ['key']) as ConnectorPatch;
        if (Object.keys(patch).length > 0) await svc.connectors.patchInTx(tx, ctx, id, patch);
      }
      // the connector first (its auth scheme decides which header an operation may not carry), then its operations
      for (const [ok, op] of Object.entries(b.operations)) {
        const was = cur?.operations[ok];
        const opId = st.ids.operations.get(`${key}.${ok}`);
        if (was === undefined || opId === undefined) {
          if (was !== undefined) throw unmet('operation_unknown');
          const created = await svc.operations.createInTx(tx, ctx, id, op as OperationInput);
          st.ids.operations.set(`${key}.${ok}`, created.id);
        } else {
          const patch = differing(was, op, ['key']) as OperationPatch;
          if (Object.keys(patch).length > 0) await svc.operations.patchInTx(tx, ctx, opId, patch);
        }
      }
      // a link the file names is made unconditionally (idempotent: a no-op when the name already matches, a refusal over an own secret that a changed file would
      // replace): a patch can clear the link for a reason the file does not show (the service treats a stored base URL it cannot parse as a change)
      await linkWanted(env, { connectorId: id }, wantedName(b.connector.secret), cur !== undefined && isDeepStrictEqual(cur.connector.secret, b.connector.secret) && !linkNeeded(change, 'connector', st.current, st.desired));
    });
  },
};

/** An operation is never a change of its own (it is part of its connector's change), so nothing is applied for the kind: any change of it is refused. */
export const operationApplier: KindApplier = {
  kind: 'operation',
  unsupported: () => 'operation_change_unsupported',
  async apply() {
    throw new PlatformError('internal', 'An operation is applied with its connector');
  },
};
