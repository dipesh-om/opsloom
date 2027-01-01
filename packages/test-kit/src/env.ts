import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { createKitClient, type KitClient } from './client.ts';
import { assertNotProd, assertTestHost } from './guard.ts';
import { KitAssertionError } from './redact.ts';
import { newRunId, readRun, workspaceName, writeRun, type RunRegistry } from './registry.ts';
import { signInApi } from './session.ts';
import { readKitSettings, runnerPassword, type KitSettings } from './settings.ts';
import { bindWbKey, runWb } from './wb.ts';

export interface WorkspaceRef {
  slug: string;
  id: string;
  key: string;
}
export interface FreshWorkspace {
  workspace: WorkspaceRef;
  /** `kit_<runId>`: a copy of environments/<base>.yaml with this key and workspace, in a temp copy of the package. */
  env: string;
  /** The temp package directory wb runs on. */
  pkgCopy: string;
  serverUrl: string;
  planId: string;
  deploymentId: string;
}
export interface TestUser {
  role: string;
  email: string;
  userId: string;
  storageState: string;
}
export interface TeardownResult {
  workspacesDeleted: number;
  runsCancelled: number;
  left: string[];
}

type Env = Record<string, string | undefined>;
interface Runner {
  client: KitClient;
  userId: string;
}
interface RunState {
  runId: string;
  settings: KitSettings;
  runner: Runner;
  fresh?: FreshWorkspace;
  sessions: Map<string, KitClient>;
}
let state: RunState | null = null;

/** The test-key client for the run's workspace, once `freshWorkspace` ran. This state lives in the process that ran setup; Playwright workers rebuild their clients from `run.json` and the storageState files (T4). */
export function runKeyClient(): KitClient | null {
  return keyClient;
}
let keyClient: KitClient | null = null;
let runKey: string | null = null;

/** The run's test key, for the setup process to hand to workers through its env (never a file). */
export function runApiKey(): string | null {
  return runKey;
}

/** The session client of the run's test user holding `role`. */
export async function sessionClientFor(role: string): Promise<KitClient | undefined> {
  return state?.sessions.get(role);
}

/** Replaces the browser sign-in (tests). The default drives the ops login page. */
export type BrowserLogin = (o: { opsUrl: string; email: string; password: string; statePath: string; allowedHosts: readonly string[] }) => Promise<void>;

/** The workspace key the server derives from a slug (`workspace-key.ts` `deriveWorkspaceKey`): the delete confirmation is this, not the slug. */
export const workspaceKeyOf = (slug: string): string => slug.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');

const password = (): string => randomBytes(18).toString('base64url'); // 24 characters, in memory only
const tokenOf = (link: string): string => link.split('/').pop() ?? '';

function jwtSub(token: string): string {
  try {
    const sub = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { sub?: unknown }).sub;
    if (typeof sub === 'string') return sub;
  } catch {
    /* fall through */
  }
  throw new KitAssertionError('wb_failed', { step: 'runner_identity' });
}

function checkHosts(s: KitSettings): void {
  assertNotProd(s.env, s.serverUrl, s.pkgDir);
  assertTestHost(s.serverUrl, { allowedHosts: s.allowedHosts });
  assertTestHost(s.opsUrl, { allowedHosts: s.allowedHosts });
}

async function signInRunner(s: KitSettings): Promise<Runner> {
  checkHosts(s);
  const session = await signInApi({ baseUrl: s.serverUrl, origin: s.opsUrl, email: s.runnerEmail, password: runnerPassword(), allowedHosts: s.allowedHosts });
  return {
    client: createKitClient({ baseUrl: s.serverUrl, auth: { bearer: session.token }, client: 'ops', allowedHosts: s.allowedHosts }),
    userId: jwtSub(await session.token()),
  };
}

function record(outDir: string, runId: string, f: (r: RunRegistry) => void): void {
  let r: RunRegistry;
  try {
    r = readRun(outDir);
  } catch {
    r = { runId, workspaces: [], users: [], rows: {} };
  }
  f(r);
  writeRun(outDir, r);
}

/** Signs a new person up with an invitation token and accepts it; returns their session. */
async function joinWithInvite(s: KitSettings, runner: Runner, slug: string, o: { email: string; role: 'admin' | 'member'; roleKeys: string[]; attributes: Record<string, unknown> }) {
  const pw = password();
  const [invited] = await runner.client.post<{ link: string }[]>(`/v1/workspaces/${encodeURIComponent(slug)}/invitations`, { emails: [o.email], role: o.role, roleKeys: o.roleKeys, attributes: o.attributes });
  const token = tokenOf(invited?.link ?? '');
  assertTestHost(s.serverUrl, { allowedHosts: s.allowedHosts }); // the new password goes there
  const upRes = await fetch(`${s.serverUrl.replace(/\/+$/, '')}/v1/auth/sign-up/email`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', origin: s.opsUrl, 'x-invite-token': token },
    body: JSON.stringify({ email: o.email, password: pw, name: o.email.split('@')[0] }),
  }).catch(() => null);
  if (!upRes?.ok) throw new KitAssertionError('http_error', { status: upRes?.status ?? 0, code: 'sign_up', path: '/v1/auth/sign-up/email' });
  const up = (await upRes.json().catch(() => ({}))) as { user?: { id?: string } };
  const session = await signInApi({ baseUrl: s.serverUrl, origin: s.opsUrl, email: o.email, password: pw, allowedHosts: s.allowedHosts });
  const client = createKitClient({ baseUrl: s.serverUrl, auth: { bearer: session.token }, client: 'ops', allowedHosts: s.allowedHosts });
  await client.post(`/v1/invitations/${encodeURIComponent(token)}/accept`);
  return { client, password: pw, userId: up.user?.id ?? jwtSub(await session.token()) };
}

export async function freshWorkspace(pkgDir: string, opts: { env: string; name?: string }): Promise<FreshWorkspace> {
  const s = readKitSettings({ ...process.env, WB_TEST_PKG_DIR: pkgDir, WB_TEST_ENV: opts.env } as Env);
  checkHosts(s); // before any request, so a refusal makes none
  const runId = newRunId();
  const runner = await signInRunner(s);
  const env = `kit_${runId}`;

  const ws = await runner.client.post<{ id: string; slug: string }>('/v1/workspaces', { name: opts.name ?? workspaceName(runId) });
  const slug = encodeURIComponent(ws.slug);
  // a fresh registry for this run, written at once: a failure below must not orphan the workspace
  rmSync(join(s.outDir, 'run.json'), { force: true });
  record(s.outDir, runId, (r) => {
    r.runId = runId;
    r.workspaces.push({ slug: ws.slug, key: workspaceKeyOf(ws.slug), id: ws.id, env: opts.env, createdAt: new Date().toISOString() });
  });
  let pkgCopy: string | null = null;
  try {
  await runner.client.put(`/v1/workspaces/${slug}/config/policy`, { environment: env });

    const approver = await joinWithInvite(s, runner, ws.slug, { email: `approver.${runId}@example.test`, role: 'admin', roleKeys: [], attributes: {} });
    const created = await runner.client.post<{ key: string }>(`/v1/workspaces/${slug}/api-keys`, {
      name: `kit-${runId}`,
      scopes: ['config:read', 'config:plan', 'config:apply', 'rows:read', 'rows:write'],
      signing: 'off',
      expiresInDays: 1,
    });
    const apiKey = created.key;

    // a temp copy of the package whose environment points at the fresh workspace
    pkgCopy = mkdtempSync(join(tmpdir(), `wbkit-${runId}-`));
    cpSync(pkgDir, pkgCopy, { recursive: true, verbatimSymlinks: true, filter: (src) => !/[\\/](node_modules|\.git|\.test-results)([\\/]|$)|[\\/]\.env[^\\/]*$|\.pem$/.test(src) });
    const baseDoc = parse(readFileSync(join(pkgDir, 'environments', `${opts.env}.yaml`), 'utf8')) as Record<string, unknown>;
    mkdirSync(join(pkgCopy, 'environments'), { recursive: true });
    writeFileSync(join(pkgCopy, 'environments', `${env}.yaml`), stringify({ ...baseDoc, key: env, server: s.serverUrl, workspace: ws.slug }));

    const fresh: FreshWorkspace = { workspace: { slug: ws.slug, id: ws.id, key: workspaceKeyOf(ws.slug) }, env, pkgCopy, serverUrl: s.serverUrl, planId: '', deploymentId: '' };
    bindWbKey(fresh, apiKey);
    const planned = (await runWb(fresh, ['plan', '--env', env])).json as { plan?: { id?: string } };
    const planId = planned.plan?.id;
    if (!planId) throw new KitAssertionError('wb_failed', { command: 'plan', reason: 'no_plan_id' });
    await approver.client.post(`/v1/workspaces/${slug}/config/plans/${encodeURIComponent(planId)}/approve`, {});
    const applied = (await runWb(fresh, ['apply', '--env', env, '--plan', planId])).json as { deployment?: { id?: string } };
    if (!applied.deployment?.id) throw new KitAssertionError('wb_failed', { command: 'apply', reason: 'no_deployment' });
    fresh.planId = planId;
    fresh.deploymentId = applied.deployment.id;
    runKey = apiKey;
    keyClient = createKitClient({ baseUrl: s.serverUrl, auth: { apiKey }, client: 'ops', allowedHosts: s.allowedHosts });
    state = { runId, settings: s, runner, fresh, sessions: new Map() };
    return fresh;
  } catch (e) {
    await deleteWorkspace(runner, ws.slug, { workspacesDeleted: 0, runsCancelled: 0, left: [] });
    if (pkgCopy) rmSync(pkgCopy, { recursive: true, force: true });
    throw e;
  }
}

async function defaultBrowserLogin(o: Parameters<BrowserLogin>[0]): Promise<void> {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${o.opsUrl.replace(/\/+$/, '')}/login`);
    assertTestHost(page.url(), { allowedHosts: o.allowedHosts }); // a redirect must not carry the password elsewhere
    const form = page.locator('form', { has: page.locator('#login-password') });
    await form.locator('#login-email').fill(o.email);
    await form.locator('#login-password').fill(o.password);
    await form.locator('button[type=submit]').click();
    await page.waitForURL((u) => !/\/login(\/|$)/.test(u.pathname), { timeout: 30_000 });
    await context.storageState({ path: o.statePath });
  } finally {
    await browser.close();
  }
}

export async function testUsers(roles: string[], opts: { workspace?: WorkspaceRef; attributes?: Record<string, Record<string, string[]>>; browserLogin?: BrowserLogin } = {}): Promise<TestUser[]> {
  if (!state) throw new KitAssertionError('unknown_workspace', { reason: 'no_fresh_workspace' });
  const { settings: s, runner, runId } = state;
  checkHosts(s);
  const ws = opts.workspace ?? state.fresh?.workspace;
  if (!ws) throw new KitAssertionError('unknown_workspace', { reason: 'no_workspace' });
  const login = opts.browserLogin ?? defaultBrowserLogin;
  const authDir = join(s.outDir, 'auth');
  mkdirSync(authDir, { recursive: true, mode: 0o700 });

  const users: TestUser[] = [];
  for (const role of roles) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(role)) throw new KitAssertionError('unknown_role', { role });
    const email = `${role}.${runId}@example.test`;
    const joined = await joinWithInvite(s, runner, ws.slug, { email, role: 'member', roleKeys: [role], attributes: opts.attributes?.[role] ?? {} });
    const statePath = join(authDir, `${role}.json`);
    await login({ opsUrl: s.opsUrl, email, password: joined.password, statePath, allowedHosts: s.allowedHosts });
    if (existsSync(statePath)) chmodSync(statePath, 0o600);
    state.sessions.set(role, joined.client); // the signed-in client; the password is not kept
    users.push({ role, email, userId: joined.userId, storageState: statePath });
    record(s.outDir, runId, (r) => r.users.push({ role, email, userId: joined.userId, workspace: ws.slug }));
  }
  return users;
}

const SWEEP_AGE_MS = 2 * 60 * 60 * 1000;
const OWNED_RE = /^wbtest-\d{9,11}-[0-9a-f]{8}$/;

async function deleteWorkspace(runner: Runner, slug: string, out: TeardownResult): Promise<void> {
  const path = `/v1/workspaces/${encodeURIComponent(slug)}`;
  try {
    const ws = await runner.client.get<{ ownerId?: string }>(path);
    if (ws.ownerId !== runner.userId) {
      out.left.push(slug);
      return;
    }
    const runs = await runner.client.get<{ items?: { id: string }[] }>(`${path}/runs?status=running`);
    for (const r of runs.items ?? []) {
      await runner.client.post(`/v1/runs/${encodeURIComponent(r.id)}/cancel`, {});
      out.runsCancelled++;
    }
    await runner.client.post(`${path}/delete`, { confirmKey: workspaceKeyOf(slug) });
    out.workspacesDeleted++;
  } catch {
    out.left.push(slug);
  }
}

/** Deletes the workspaces in this run's registry (only `wbtest-*` slugs the runner owns), cancelling their running runs first. */
export async function teardown(opts: { keep?: boolean } = {}): Promise<TeardownResult> {
  const out: TeardownResult = { workspacesDeleted: 0, runsCancelled: 0, left: [] };
  const s = state?.settings ?? readKitSettings();
  let reg: RunRegistry;
  try {
    reg = readRun(s.outDir);
  } catch {
    return out;
  }
  if (opts.keep) return { ...out, left: reg.workspaces.map((w) => w.slug) };
  const runner = state?.runner ?? (await signInRunner(s));
  for (const w of reg.workspaces) {
    if (!OWNED_RE.test(w.slug)) out.left.push(w.slug);
    else await deleteWorkspace(runner, w.slug, out);
  }
  if (state?.fresh) rmSync(state.fresh.pkgCopy, { recursive: true, force: true });
  state = null;
  keyClient = null;
  runKey = null;
  delete process.env.WB_TEST_RUN_KEY;
  return out;
}

/** Removes runner-owned `wbtest-*` workspaces older than `maxAgeMs` (default 2 h) that earlier runs left. */
export async function sweepStale(maxAgeMs: number = SWEEP_AGE_MS): Promise<TeardownResult> {
  const out: TeardownResult = { workspacesDeleted: 0, runsCancelled: 0, left: [] };
  const s = state?.settings ?? readKitSettings();
  const runner = state?.runner ?? (await signInRunner(s));
  // the list answers summaries (slug, role, status); ownership is checked again on the workspace itself before any delete
  const all = await runner.client.get<{ slug: string; role?: string; status?: string }[]>('/v1/workspaces');
  for (const w of all) {
    if (w.role !== 'owner' || (w.status ?? 'active') !== 'active' || !OWNED_RE.test(w.slug)) continue;
    const made = Number(w.slug.split('-')[1]) * 1000;
    if (Date.now() - made < maxAgeMs) continue;
    await deleteWorkspace(runner, w.slug, out);
  }
  return out;
}
