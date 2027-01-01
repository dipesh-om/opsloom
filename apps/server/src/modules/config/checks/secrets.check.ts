import { objectId, type Change } from '@wb/config-format';
import type { CheckFinding } from '@wb/types';
import { sql } from 'kysely';
import { clientIdLinkOf, linkNeeded } from '../apply/appliers/integration-secrets';
import type { PlanCheck } from '../plan/checks';
import { finding } from './finding';

/**
 * The `${NAME}` placeholders of the package that the environment has no value for. The analysis of the package stops the plan with `unresolved_placeholder` before any
 * check can run (nothing is planned over a package that cannot be resolved), so the plan service turns that refusal into this finding. A placeholder is a fact of the
 * package and the environment, not a risk: check `placeholder` is one of the plan's hard checks (never acceptable). The names are placeholder names from the files
 * (UPPER_SNAKE), never a value.
 */
export function placeholderFinding(details: unknown): CheckFinding {
  const names = (details as { unresolved?: unknown } | undefined)?.unresolved;
  const list = Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(n)).sort() : [];
  return finding('placeholder', 'blocks', 'package', 'placeholder_unresolved', `${list.length || 'Some'} placeholders of the package have no value in this environment: ${list.map((n) => '${' + n + '}').join(', ')}`, list.length || 1, list);
}

/**
 * `secret_unset`: a secret name the package uses that the workspace does not hold: the connectors and inflows whose link the apply would make (`linkNeeded`: new,
 * a different name, or a change of what the stored credential is bound to; their `secret: {secret: NAME}` link) and the names this environment's file lists under `secrets:`. It reads which names are set, never a value. The apply refuses the same link (`secret_missing`), so
 * the finding blocks, and it is a fact of the target (check `secrets`, never acceptable).
 */
export const secretsCheck: PlanCheck = {
  name: 'secrets',
  async run(i) {
    const used = new Map<string, Set<string>>();
    const use = (name: string | undefined, id: string): void => {
      if (name !== undefined) used.set(name, (used.get(name) ?? new Set()).add(id));
    };
    for (const c of i.changes as Change[]) {
      // an oauth2 connector's `clientId` link is read at the call: the name must be set too
      if (c.kind === 'connector' && c.op !== 'remove' && c.op !== 'rename') use(clientIdLinkOf(i.desired, c.key), c.id);
      // the apply's own rule for when a link is made (`linkNeeded`): an own secret exported under its fallback name stays as it is, so it is never asked for
      if ((c.kind !== 'connector' && c.kind !== 'inflow') || !linkNeeded(c, c.kind, i.current, i.desired)) continue;
      use(c.kind === 'connector' ? i.desired.connectors[c.key]?.connector.secret?.secret : i.desired.inflows[c.key]?.connection.secret?.secret, c.id);
    }
    for (const name of i.desired.environments[i.env.name]?.secrets ?? []) use(name, objectId('environment', i.env.name));
    if (used.size === 0) return [];
    const have = new Set(
      (await sql<{ name: string }>`select name from public.config_secret_names where workspace_id = ${i.ctx.workspaceId}::uuid and name = any (${[...used.keys()]}::text[])`.execute(i.tx)).rows.map((r) => r.name),
    );
    const out: CheckFinding[] = [];
    for (const [name, ids] of [...used].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (have.has(name)) continue;
      out.push(finding('secrets', 'blocks', `secret:${name}`, 'secret_unset', `Secret ${name} is not set in this workspace; set it before applying`, ids.size, [...ids].sort()));
    }
    return out;
  },
};
