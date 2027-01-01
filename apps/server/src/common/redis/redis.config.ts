import { isIP } from 'node:net';
import type { RedisOptions } from 'ioredis';

// Supabase reduction §6.11. Pure: no module connects to Redis here; later steps pass these options to BullMQ.

/**
 * Hash-tagged queue prefix. Every key of every queue starts with `{wb}:`, so they all hash to one slot: harmless on a
 * single node, and a later move to cluster mode needs no key migration.
 */
export const QUEUE_PREFIX = '{wb}';

export interface RedisEnv {
  REDIS_URL?: string;
  REDIS_PASSWORD?: string;
  REDIS_TLS_CA?: string;
}

/** REDIS_TLS_CA is PEM text or base64 of the PEM (an env var cannot hold a path portably). */
function decodeCa(v: string): string {
  // an env var often carries the PEM on one line with literal "\n" sequences
  const pem = v.includes('-----BEGIN') ? v : Buffer.from(v, 'base64').toString('utf8');
  if (!pem.includes('-----BEGIN')) throw new Error('REDIS_TLS_CA must be a PEM certificate or its base64');
  return pem.replace(/\\n/g, '\n');
}

/**
 * ioredis options for BullMQ from the env; `undefined` when REDIS_URL is unset (Redis not configured).
 * - `maxRetriesPerRequest: null` is required by BullMQ for blocking connections (Worker); BullMQ warns or throws otherwise.
 * - `enableReadyCheck` stays on (ioredis default); BullMQ runs its own INFO eviction check on connect, independent of it.
 * - TLS: `rediss://` or a CA; the host is the SNI name (omitted for an IP host). AUTH: URL credentials win over REDIS_PASSWORD.
 */
export function redisConnectionOptions(env: RedisEnv): RedisOptions | undefined {
  if (!env.REDIS_URL) return undefined;
  const u = new URL(env.REDIS_URL);
  const dbIndex = u.pathname.replace(/^\//, '');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const tls =
    u.protocol === 'rediss:' || env.REDIS_TLS_CA
      ? { ...(isIP(host) ? {} : { servername: host }), ...(env.REDIS_TLS_CA ? { ca: decodeCa(env.REDIS_TLS_CA) } : {}) }
      : undefined;
  return {
    host,
    port: u.port ? Number(u.port) : 6379,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    password: u.password ? decodeURIComponent(u.password) : env.REDIS_PASSWORD,
    db: dbIndex ? Number(dbIndex) : 0,
    tls,
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  };
}
