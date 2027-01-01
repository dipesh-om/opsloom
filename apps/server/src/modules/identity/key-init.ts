import { buildAuth } from './auth';
import type { IdentityConfig } from './identity.config';

/**
 * `IDENTITY_KEY_INIT=true` (spec 15.6 step 2): makes the one ES256 key in `identity.jwks` and returns. Idempotent:
 * with a key present nothing is created (`JwksStore.createJwk` inserts only into an empty table, under a lock).
 * Needs no mail transport. `created` says whether this call made the key.
 */
export async function initIdentityKey(cfg: IdentityConfig): Promise<{ created: boolean; keys: number }> {
  const rt = await buildAuth(cfg, null);
  try {
    const before = await rt.jwks.count();
    const set = (await rt.auth.api.getJwks()) as unknown as { keys: unknown[] }; // creates the key when none exists
    return { created: before === 0, keys: set.keys.length };
  } finally {
    await rt.close();
  }
}
