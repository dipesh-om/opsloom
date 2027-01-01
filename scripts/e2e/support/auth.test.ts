import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { clearSignInRateLimit } from './auth.ts';

const LOOPBACK = 'postgres://u:p@127.0.0.1:5432/db';

describe('[testing] e2e rate-limit clearing', () => {
  test('clears the sign-in counters and the API buckets when opted in on a loopback database', async () => {
    const ran: string[] = [];
    await clearSignInRateLimit({ E2E_CLEAR_RATE_LIMITS: '1', DB_URL: LOOPBACK }, async (q) => void ran.push(q));
    assert.deepEqual(ran, ['delete from identity.rate_limits', 'delete from public.rate_buckets']);
  });

  test('does nothing without the opt-in, without a database URL, or on a remote database', async () => {
    const ran: string[] = [];
    const run = async (q: string) => void ran.push(q);
    await clearSignInRateLimit({ DB_URL: LOOPBACK }, run);
    await clearSignInRateLimit({ E2E_CLEAR_RATE_LIMITS: '1' }, run);
    await clearSignInRateLimit({ E2E_CLEAR_RATE_LIMITS: '1', DB_URL: 'postgres://u:p@db.example.com:5432/db' }, run);
    await clearSignInRateLimit({ E2E_CLEAR_RATE_LIMITS: '0', DB_URL: LOOPBACK }, run);
    assert.deepEqual(ran, []);
  });
});
