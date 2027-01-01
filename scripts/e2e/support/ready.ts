import fs from 'node:fs';
import path from 'node:path';
import { urlFrom } from './urls.ts';
export type ServiceName = 'server' | 'builder' | 'ops' | 'mocks' | 'mailpit';
type Env = Record<string, string | undefined>;

/** Where each dependency of a full-stack run answers, from the env of `.env.local` / the track stack. */
export function stackUrls(env: Env = process.env): Record<ServiceName, string> {
  const server = urlFrom(env, 'SERVER_URL');
  const mocks = env.MOCKS_URL ?? (env.MOCKS_PORT ? `http://127.0.0.1:${env.MOCKS_PORT}` : urlFrom(env, 'MOCKS_URL'));
  return {
    server: `${server}/health/ready`,
    builder: urlFrom(env, 'BUILDER_URL'),
    ops: urlFrom(env, 'OPS_URL'),
    mocks: `${mocks}/health`,
    // Supabase-era inbox; the plain stack (Better Auth, no email round trip) has none, so it is checked only when named.
    mailpit: env.MAILPIT_URL ? `${env.MAILPIT_URL}/api/v1/info` : '',
  };
}

const ORDER: ServiceName[] = ['server', 'builder', 'ops', 'mocks', 'mailpit'];

const DEFAULT_BUDGET_MS = 90_000;
const TRY_TIMEOUT_MS = 10_000;

/**
 * Waits for every dependency (in parallel) and throws one error naming each that never answered 2xx, with its last status or error.
 * A Next dev server compiles its first page on the first request, and on a loaded runner that takes longer than one short probe, so each
 * service is retried (1 s apart, 10 s per try) until it answers or the budget runs out: 90 s, E2E_READY_BUDGET_MS or opts.budgetMs.
 * Mailpit belongs to the old Supabase CLI stack; the plain stack has none, so it is checked only when MAILPIT_URL is set.
 */
export async function assertStackReady(
  opts: { fetch?: typeof fetch; urls?: Partial<Record<ServiceName, string>>; env?: Env; budgetMs?: number; pauseMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; logs?: Partial<Record<ServiceName, string>> } = {},
): Promise<void> {
  const doFetch = opts.fetch ?? fetch;
  const env = opts.env ?? process.env;
  const urls = { ...stackUrls(opts.env), ...opts.urls };
  const names = ORDER.filter((n) => n !== 'mailpit' || env.MAILPIT_URL || opts.urls?.mailpit);
  const budgetMs = opts.budgetMs ?? (Number(env.E2E_READY_BUDGET_MS) || DEFAULT_BUDGET_MS);
  const pauseMs = opts.pauseMs ?? 1000;
  // where scripts/ui-audit/ci.sh writes the dev servers' output; a service without a log file simply adds nothing to the error
  const logs = opts.logs ?? { builder: path.resolve('.test-results/ui-audit/builder.log'), ops: path.resolve('.test-results/ui-audit/ops.log') };
  // injectable so a test can drive the budget with a fake clock instead of real time (a loaded runner stalls real time)
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + budgetMs;
  const down = await Promise.all(
    names.map(async (name) => {
      let last = '';
      let body = '';
      for (;;) {
        try {
          const res = await doFetch(urls[name], { signal: AbortSignal.timeout(Math.min(TRY_TIMEOUT_MS, Math.max(budgetMs, 1))) });
          if (res.ok) return null;
          last = `HTTP ${res.status}`;
          body = await res.text().then((t) => t.split('\n').slice(0, 15).join('\n').slice(0, 3000), () => ''); // the Next error text usually names the cause
        } catch (e) {
          last = e instanceof Error ? e.message : String(e);
          body = '';
        }
        if (now() + pauseMs >= deadline) return { line: `${name} (${urls[name]}: ${last})`, more: detail(name, body, logs[name]) };
        await sleep(pauseMs);
      }
    }),
  );
  const missing = down.filter((d): d is { line: string; more: string } => d !== null);
  // one line naming every service (what a reader greps for), then each service's evidence
  if (missing.length) throw new Error(`Stack not ready: ${missing.map((m) => m.line).join(', ')}${missing.map((m) => m.more).join('')}`);
}

/** The first lines of the failing response and the last 20 lines of the service log, each under a label; '' when there is nothing to show. */
function detail(name: string, body: string, logFile: string | undefined): string {
  let out = body.trim() ? `\n--- ${name}: response body (first 15 lines) ---\n${body.trim()}` : '';
  try {
    if (logFile) out += `\n--- ${path.basename(logFile)} (last 20 lines) ---\n${fs.readFileSync(logFile, 'utf8').trimEnd().split('\n').slice(-20).join('\n')}`;
  } catch {
    // no log file at that path: nothing to add
  }
  return out;
}
