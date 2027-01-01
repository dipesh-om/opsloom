// Smoke checks of a live restore (CLEAN2 Task 3), run after the server is back: node scripts/seed/live-restore.mjs smoke <sha>.
// NOTE: a restored dump holds neither the live admin nor the platform owner; fresh-seed-1 steps 8 and 9 must follow (the CLI prints it after a pass).
// Returns the problems as lines (empty = fine); a check that cannot run is a problem. Prints and returns no secret.
import { signInForToken } from '../lib/better-auth-token.mjs';
import { verifyCounts } from '../lib/snapshot-restore.mjs';
import { DEV_PASSWORD, readDemoPasswordFile } from './lib/demo-password.mjs';

// state the running server and the sign-ins below change on their own (the snapshot builder's idempotence check ignores the same tables)
const VOLATILE = /^(identity\.(sessions|verifications|jwks|rate_limits)|public\.(rate_buckets|queue_outbox|audit_log|scheduler_runs))$/;

// live-after-restore.sql deletes the 3 demo platform staff (pat, quinn, vera): their user, credential account, profile and platform membership
export const AFTER_RESTORE_STAFF = 3;
const AFTER_RESTORE_REMOVED = ['identity.users', 'identity.accounts', 'public.profiles', 'public.platform_members'];

const note = (what, e) => `${what}: ${String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200)}`;

/**
 * @param {{ platformUrl: string, demoEmail: string, demoPasswordFile: string, manifest: { counts: Record<string, number> },
 *           builderUrl?: string, readCounts?: () => Promise<Record<string, number|string>>, fetch?: typeof fetch }} o
 *   builderUrl is the origin Better Auth trusts for the sign-in; readCounts returns the live row counts (COUNTS_SQL) keyed like the manifest's.
 */
export async function smoke({ platformUrl, demoEmail, demoPasswordFile, manifest, builderUrl, readCounts, unpopulatedViews, waitMs = 180_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), fetch: f = globalThis.fetch }) {
  const problems = [];
  const base = String(platformUrl ?? '').replace(/\/+$/, '');
  if (!base || !demoEmail || !demoPasswordFile || !builderUrl) return ['smoke needs platformUrl, demoEmail, demoPasswordFile and builderUrl'];

  try {
    const r = await f(`${base}/health/ready`);
    if (!r.ok) problems.push(`/health/ready answered ${r.status}`);
  } catch (e) {
    problems.push(note('/health/ready is not reachable', e));
  }

  let password = null;
  try {
    password = readDemoPasswordFile(demoPasswordFile);
  } catch (e) {
    problems.push(note('demo password file', e));
  }
  if (password !== null) {
    try {
      await signInForToken(base, demoEmail, password, { origin: builderUrl, fetch: f });
    } catch (e) {
      problems.push(note('the demo user cannot sign in with the private password', e));
    }
    try {
      await signInForToken(base, demoEmail, DEV_PASSWORD, { origin: builderUrl, fetch: f });
      problems.push('the demo user signs in with the public dev password');
    } catch {
      /* refused, as it must be */
    }
  }

  if (typeof readCounts !== 'function') problems.push('no way to read the live row counts');
  else {
    try {
      const pick = (c) => Object.fromEntries(Object.entries(c).filter(([t]) => !VOLATILE.test(t)));
      const expected = pick(manifest?.counts ?? {});
      for (const t of AFTER_RESTORE_REMOVED) if (typeof expected[t] === 'number') expected[t] -= AFTER_RESTORE_STAFF; // steps 8 and 9 add the live admin and owner later
      problems.push(...verifyCounts(expected, pick(await readCounts())).map((l) => `row count ${l}`));
    } catch (e) {
      problems.push(note('row counts', e));
    }
  }

  // the restore leaves the report views unpopulated and makes the ready reports due; the scheduler fills them within a tick (or "refreshing" for a while)
  if (typeof unpopulatedViews === 'function' && Number(manifest?.counts?.['public.reports'] ?? 0) > 0) {
    try {
      let left = await unpopulatedViews();
      for (let waited = 0; left > 0 && waited < waitMs; waited += 5000) {
        await sleep(5000);
        left = await unpopulatedViews();
      }
      if (left > 0) problems.push(`${left} report view(s) are still unpopulated after ${Math.round(waitMs / 1000)} s: the scheduler has not refreshed the due reports (is the worker up?)`);
    } catch (e) {
      problems.push(note('report views', e));
    }
  }
  return problems;
}
