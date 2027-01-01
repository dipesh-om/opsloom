import { readFileSync } from 'node:fs';
import { configureKit, resetKit } from './builders.ts';
import { createKitClient, type KitClient } from './client.ts';
import { assertNotProd, assertTestHost } from './guard.ts';
import { KitAssertionError } from './redact.ts';
import { readRun, type RunRegistry } from './registry.ts';
import { readKitSettings, type KitSettings } from './settings.ts';

export interface WorkerKit {
  settings: KitSettings;
  run: RunRegistry;
  workspaceSlug: string;
  /** The session client of the test user holding `role`: its cookie comes from the saved storageState, so no password is needed. */
  as(role: string): KitClient;
  storageStateOf(role: string): string;
}

/** Cookies of a storageState that apply to `serverUrl`'s host (the port is not part of a cookie's scope). */
function cookieHeader(statePath: string, serverUrl: string): string {
  const host = new URL(serverUrl).hostname;
  let state: { cookies?: { name: string; value: string; domain: string }[] };
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    throw new KitAssertionError('wb_failed', { step: 'storage_state' }); // a parser message can quote the cookies
  }
  return (state.cookies ?? []).filter((c) => c.domain.replace(/^\./, '') === host).map((c) => `${c.name}=${c.value}`).join('; ');
}

let cached: WorkerKit | null = null;

export function resetWorkerKit(): void {
  cached = null;
}

/** Rebuilds the run's context in a Playwright worker from the env, `run.json` and the storageState files (setup ran in another process). */
export function workerKit(env: Record<string, string | undefined> = process.env): WorkerKit {
  if (cached) return cached;
  const settings = readKitSettings(env);
  const run = readRun(settings.outDir);
  const ws = run.workspaces[0];
  if (!ws) throw new KitAssertionError('unknown_workspace', { reason: 'empty_registry' });
  assertNotProd(settings.env, settings.serverUrl, settings.pkgDir);
  assertTestHost(settings.opsUrl, { allowedHosts: settings.allowedHosts });
  const key = env.WB_TEST_RUN_KEY;
  if (!key) throw new KitAssertionError('wb_failed', { step: 'no_run_key' });

  const storageStateOf = (role: string): string => `${settings.outDir}/auth/${role}.json`;
  const sessions = new Map<string, KitClient>();
  const as = (role: string): KitClient => {
    if (!run.users.some((u) => u.role === role)) throw new KitAssertionError('unknown_role', { role });
    let c = sessions.get(role);
    if (!c) {
      const cookie = cookieHeader(storageStateOf(role), settings.serverUrl);
      let token: { value: string; exp: number } | null = null;
      c = createKitClient({
        baseUrl: settings.serverUrl,
        client: 'ops',
        allowedHosts: settings.allowedHosts,
        auth: {
          bearer: async () => {
            if (token && token.exp - 60_000 > Date.now()) return token.value;
            const res = await fetch(`${settings.serverUrl.replace(/\/+$/, '')}/v1/auth/token`, { headers: { cookie }, redirect: 'manual' });
            const body = (await res.json().catch(() => ({}))) as { token?: unknown };
            if (!res.ok || typeof body.token !== 'string') throw new KitAssertionError('http_error', { status: res.status, code: 'token', path: '/v1/auth/token' });
            let exp: unknown;
            try {
              exp = (JSON.parse(Buffer.from(body.token.split('.')[1] ?? '', 'base64url').toString() || '{}') as { exp?: unknown }).exp;
            } catch {
              exp = undefined; // unreadable expiry: refetch each time
            }
            token = { value: body.token, exp: typeof exp === 'number' ? exp * 1000 : Date.now() + 600_000 };
            return body.token;
          },
        },
      });
      sessions.set(role, c);
    }
    return c;
  };

  resetKit();
  configureKit({
    client: createKitClient({ baseUrl: settings.serverUrl, auth: { apiKey: key }, client: 'ops', allowedHosts: settings.allowedHosts }),
    workspaceId: ws.slug,
    outDir: settings.outDir,
    rows: run.rows,
    sessionFor: async (role) => (run.users.some((u) => u.role === role) ? as(role) : undefined),
  });
  cached = { settings, run, workspaceSlug: ws.slug, as, storageStateOf };
  return cached;
}
