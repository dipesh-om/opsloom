import type { AttributeDefinitionDTO } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { resolveDerivedLists } from '../access/scope/derived';

/**
 * CE-A5 delegation (design ce-a5-reports-lookup.md §6). A `member` attribute such as `reports_to` decides who sees whom,
 * so a caller who is not an owner or admin may only edit it inside their own reporting line (`actor.team.<key>`):
 * the member being edited must already be in the team, and the new value must be the caller or in the team.
 * Invitations are held to the same value rule, at create and again at accept. A delegate may not point a member at
 * someone inside that member's own subtree (a loop would pull both out of the delegate's line). Clearing a value of a
 * team member is allowed: they are the delegate's own people.
 */
export class AttributesDenied extends PlatformError {
  constructor(
    readonly key: string,
    readonly reason: 'target_outside_team' | 'value_outside_team' | 'value_in_subtree',
    readonly targetId: string | null,
  ) {
    super(
      'forbidden',
      reason === 'target_outside_team'
        ? `You can only change "${key}" for members of your own team.`
        : reason === 'value_in_subtree'
          ? `"${key}" can't be set to someone who reports to this member (it would make a loop).`
          : `"${key}" can only be set to yourself or a member of your own team.`,
      { key, reason },
    );
  }
}

type Def = Pick<AttributeDefinitionDTO, 'key' | 'type'>;

const idOf = (v: unknown): string | null => (typeof v === 'string' ? v.toLowerCase() : null);

/**
 * Throws `AttributesDenied` when a non-admin `caller` changes a member attribute outside their team. `before` is the
 * target's stored values (`{}` for an invitation, which has no target yet), `after` the values about to be stored.
 * Owners and admins, and edits that touch no member attribute, pass without a query.
 */
export async function assertDelegatedMemberAttributes(
  tx: Transaction<DB>,
  workspaceId: string,
  caller: { userId: string; admin: boolean },
  defs: readonly Def[],
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  target: { userId: string } | null,
): Promise<void> {
  if (caller.admin) return;
  const keys = defs.filter((d) => d.type === 'member' && idOf(before[d.key]) !== idOf(after[d.key])).map((d) => d.key);
  if (keys.length === 0) return;
  const team = (await resolveDerivedLists(tx, workspaceId, caller.userId, { actorReports: [], actorTeam: keys })).team;
  for (const key of keys) {
    const mine = new Set(team[key] ?? []);
    if (target && !mine.has(target.userId.toLowerCase())) throw new AttributesDenied(key, 'target_outside_team', target.userId);
    const next = idOf(after[key]);
    if (next !== null && next !== caller.userId.toLowerCase() && !mine.has(next)) throw new AttributesDenied(key, 'value_outside_team', target?.userId ?? null);
    if (next !== null && target) {
      const below = (await resolveDerivedLists(tx, workspaceId, target.userId, { actorReports: [], actorTeam: [key] })).team[key] ?? [];
      if (next === target.userId.toLowerCase() || below.includes(next)) throw new AttributesDenied(key, 'value_in_subtree', target.userId);
    }
  }
}

/** The changed member attributes as `{key: {from, to}}`, for the audit row (empty when none changed). */
export function memberAttributeChanges(defs: readonly Def[], before: Record<string, unknown>, after: Record<string, unknown>): Record<string, { from: string | null; to: string | null }> {
  const out: Record<string, { from: string | null; to: string | null }> = {};
  for (const d of defs) {
    if (d.type !== 'member') continue;
    const from = idOf(before[d.key]);
    const to = idOf(after[d.key]);
    if (from !== to) out[d.key] = { from, to };
  }
  return out;
}
