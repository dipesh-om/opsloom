import type { Pool } from 'pg';
import type { IdentityConfig } from './identity.config';

/**
 * (SP1-01d) Must this user keep their second factor on? True when a workspace they are an active member of requires one for one of
 * their roles (`settings.mfaRequiredRoles`), or they are a platform member and `PLATFORM_REQUIRE_AAL2` is on. A boolean only: which
 * workspace or role never leaves the database (`identity.mfa_policy_covers`, `identity.is_platform_member`).
 */
export async function mfaRequiredByPolicy(pool: Pick<Pool, 'query'>, cfg: Pick<IdentityConfig, 'platformRequireAal2'>, userId: string): Promise<boolean> {
  const r = await pool.query<{ ws: boolean; platform: boolean }>(
    'select identity.mfa_policy_covers($1) as ws, case when $2::boolean then identity.is_platform_member($1) else false end as platform',
    [userId, cfg.platformRequireAal2 === true],
  );
  return r.rows[0]?.ws === true || r.rows[0]?.platform === true;
}
