import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RATE_LIMIT_KEY, type RouteRateLimit } from '../../common/rate-limit';
import { type Actor, runWithRequestContext } from '../../common/request-context';
import { UPLOAD_LINK_CAP } from '../../common/storage/storage-common';
import { AttachmentsController } from '../collab/attachments.controller';
import { CsvController } from '../inflow/csv/csv.controller';
import { RowsController } from '../rows/rows.controller';
import { RateLimitGuard } from './ratelimit.guard';
import type { RateLimitOpts, RateLimitResult } from './ratelimit.service';

// #969: one person can ask for only so many signed upload links per hour, counted across the three issuers.

const ISSUERS = {
  inflow_csv: CsvController.prototype.uploadUrl,
  row_file: RowsController.prototype.uploadUrl,
  row_attachment: AttachmentsController.prototype.uploadUrl,
};
type Issuer = keyof typeof ISSUERS;

function fakeLimits() {
  const tokens = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    take: async (_ws: string, key: string, opts: RateLimitOpts): Promise<RateLimitResult> => {
      keys.push(key);
      const left = tokens.get(key) ?? opts.capacity;
      if (left < 1) return { allowed: false, retryAfterSeconds: 11 };
      tokens.set(key, left - 1);
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

const user = (id: string): Actor => ({ kind: 'user', userId: id, roles: [], attributes: {} });

async function ask(limits: ReturnType<typeof fakeLimits>, issuer: Issuer, actor: Actor) {
  // the general limits (workspace, per key, per user) are far above the cap, so only the route's own bucket can refuse here
  const big = { capacity: 100_000, refillPerMinute: 100_000 };
  const guard = new RateLimitGuard(new Reflector(), limits as never, big, big, big);
  const ctx = {
    getHandler: () => ISSUERS[issuer],
    getClass: () => ({}),
    getType: () => 'http',
    switchToHttp: () => ({ getResponse: () => ({ setHeader: () => undefined }) }),
  } as unknown as ExecutionContext;
  return runWithRequestContext({ requestId: 'r', actor, workspaceId: 'ws-1' }, () => guard.canActivate(ctx).then(() => 'ok' as const, (e: { code?: string; details?: unknown }) => e));
}

describe('[security] the per-person cap on signed upload links (#969)', () => {
  test('all three issuers carry the same per-caller bucket, with an hourly allowance', () => {
    for (const [name, handler] of Object.entries(ISSUERS)) {
      const meta = Reflect.getMetadata(RATE_LIMIT_KEY, handler) as RouteRateLimit | undefined;
      expect({ name, bucket: meta?.bucket, perCaller: meta?.perCaller }).toEqual({ name, bucket: 'upload-link', perCaller: true });
      expect(meta?.capacity).toBe(UPLOAD_LINK_CAP.capacity);
      expect((meta?.refillPerMinute ?? 0) * 60).toBe(UPLOAD_LINK_CAP.capacity); // a full allowance comes back in an hour
    }
  });

  test('the allowance is shared by the three issuers: it runs out across them and then answers 429 rate_limited with a retry time', async () => {
    const limits = fakeLimits();
    const names = Object.keys(ISSUERS) as Issuer[];
    for (let i = 0; i < UPLOAD_LINK_CAP.capacity; i++) expect(await ask(limits, names[i % 3]!, user('u1'))).toBe('ok');
    for (const name of names) {
      expect(await ask(limits, name, user('u1'))).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: 11 } });
      expect(limits.keys.at(-1)).toBe('route:upload-link:user:u1'); // refused by the upload-link bucket, not a general one
    }
  });

  test('another person of the same workspace still has the full allowance', async () => {
    const limits = fakeLimits();
    for (let i = 0; i < UPLOAD_LINK_CAP.capacity; i++) await ask(limits, 'row_file', user('u1'));
    expect(await ask(limits, 'row_file', user('u1'))).toMatchObject({ code: 'rate_limited' });
    expect(limits.keys.at(-1)).toBe('route:upload-link:user:u1');
    expect(await ask(limits, 'inflow_csv', user('u2'))).toBe('ok');
  });
});
