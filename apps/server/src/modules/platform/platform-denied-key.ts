/**
 * The `private.platform_audit` coalesce key of a `denied.platform.*` row. A non-member can probe with a valid token and no
 * role at all, so those denials share one row per actor and action per hour; every other refusal (a member below the
 * permission, no second factor) is per minute. Hour keys (13 chars) and minute keys (16 chars) never collide.
 */
export function deniedCoalesceKey(code: string, now: Date = new Date()): string {
  const iso = now.toISOString();
  return code === 'not_platform_member' ? iso.slice(0, 13) : iso.slice(0, 16);
}
