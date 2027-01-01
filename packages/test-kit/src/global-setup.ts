import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { configureKit, loadFixtures } from './builders.ts';
import { freshWorkspace, runApiKey, runKeyClient, sessionClientFor, sweepStale, testUsers } from './env.ts';
import { assertTestHost } from './guard.ts';
import { KitAssertionError } from './redact.ts';
import { readKitSettings } from './settings.ts';

/** The platform's readiness and the ops app, both over the host guard; names the service that is down, never a body. */
export async function assertStackReady(urls: { server: string; ops: string }, allowedHosts: readonly string[], doFetch: typeof fetch = fetch): Promise<void> {
  const checks: [string, string][] = [['server', `${urls.server.replace(/\/+$/, '')}/health/ready`], ['ops', urls.ops]];
  const down: string[] = [];
  for (const [name, url] of checks) {
    assertTestHost(url, { allowedHosts });
    try {
      const res = await doFetch(url, { signal: AbortSignal.timeout(3000), redirect: 'manual' });
      if (res.status >= 400) down.push(name);
    } catch {
      down.push(name);
    }
  }
  if (down.length) throw new KitAssertionError('wb_failed', { step: 'stack_not_ready', down: down.join(',') });
}

/** Playwright globalSetup: ready check, a fresh workspace, one user per role file, optional fixtures. */
export default async function globalSetup(): Promise<void> {
  const s = readKitSettings();
  await assertStackReady({ server: s.serverUrl, ops: s.opsUrl }, s.allowedHosts);
  if (process.env.WB_TEST_KEEP !== '1') await sweepStale().catch(() => undefined); // leftovers from crashed runs; never blocks this run, and never touches kept ones
  const fresh = await freshWorkspace(s.pkgDir, { env: s.env });
  const roles = readdirSync(join(s.pkgDir, 'workspace', 'roles')).filter((f) => f.endsWith('.yaml')).map((f) => f.replace(/\.yaml$/, ''));
  await testUsers(roles);
  process.env.WB_TEST_RUN_KEY = runApiKey() ?? ''; // workers inherit it; the key is never written to a file
  configureKit({ client: runKeyClient()!, workspaceId: fresh.workspace.slug, outDir: s.outDir, sessionFor: sessionClientFor });
  if (process.env.WB_TEST_FIXTURES_DIR) await loadFixtures(process.env.WB_TEST_FIXTURES_DIR);
}
