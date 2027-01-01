import { Injectable } from '@nestjs/common';

export type RateLimitedKind = 'workspace' | 'user' | 'api_key' | 'route' | 'inflow' | 'integration' | 'host_verify';

export interface RateLimitedEvent {
  at: string;
  workspaceId: string;
  kind: RateLimitedKind;
  /** The route bucket name for `route`, else the class name. Never a user or key id. */
  label: string;
  retryAfterSeconds: number;
}

const tail = (id: string): string => `…${id.slice(-6)}`;

/**
 * How a bucket key is shown: the class, never a full id. Keys: `api`, `user:<id>`, `apikey:<id>`, `route:<bucket>[:<caller>]`,
 * `inflow:preview`, `inflow:<connection>`, `inflow_webhook:<sync>`, `inflow_webhook_auth:<sync>`, `integrations:<operation>`,
 * `host-verify`. Connection, sync and operation ids show their last six characters so two rows can be told apart.
 */
export function describeBucketKey(key: string): { kind: RateLimitedKind; label: string } {
  if (key === 'api') return { kind: 'workspace', label: 'workspace' };
  if (key.startsWith('user:')) return { kind: 'user', label: 'user' };
  if (key.startsWith('apikey:')) return { kind: 'api_key', label: 'api key' };
  if (key.startsWith('route:')) return { kind: 'route', label: key.slice('route:'.length).split(':')[0] ?? '' };
  if (key === 'host-verify') return { kind: 'host_verify', label: 'host verification' };
  if (key === 'inflow:preview') return { kind: 'inflow', label: 'preview' };
  if (key.startsWith('inflow_webhook_auth:')) return { kind: 'inflow', label: `webhook auth ${tail(key.slice('inflow_webhook_auth:'.length))}` };
  if (key.startsWith('inflow_webhook:')) return { kind: 'inflow', label: `webhook ${tail(key.slice('inflow_webhook:'.length))}` };
  if (key.startsWith('inflow:')) return { kind: 'inflow', label: `connection ${tail(key.slice('inflow:'.length))}` };
  if (key.startsWith('integrations:')) return { kind: 'integration', label: `operation ${tail(key.slice('integrations:'.length))}` };
  return { kind: 'route', label: key.split(':')[0] ?? key };
}

export const RATE_LIMIT_EVENTS_CAPACITY = 100;

/**
 * The newest 429s this API instance answered, in memory (SP1-04). Bounded ring: a flood of 429s costs a constant amount of
 * memory and no database write. It is per instance and lost on restart; the shared state is the bucket table.
 */
@Injectable()
export class RateLimitEvents {
  readonly since = new Date().toISOString();
  readonly #items: RateLimitedEvent[] = [];

  record(workspaceId: string, bucketKey: string, retryAfterSeconds: number, now: Date = new Date()): void {
    this.#items.push({ at: now.toISOString(), workspaceId, ...describeBucketKey(bucketKey), retryAfterSeconds });
    if (this.#items.length > RATE_LIMIT_EVENTS_CAPACITY) this.#items.shift();
  }

  /** Newest first. */
  recent(): RateLimitedEvent[] {
    return [...this.#items].reverse();
  }
}
