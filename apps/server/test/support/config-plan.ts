// Shared helpers of the plan and apply specs of config as code (fictional data only): a workspace whose environment is set, the fixture package as files,
// and the plan, approve and deploy routes as a person or an API key calls them.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { renderPackage, type PackageModel } from '@wb/config-format';
import type { ApiKeyScope, PlanDTO, PlanRequest } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { adminSql } from './db';
import { makeWorkspace } from './factories';
import { as } from './http';
import { drainQueue } from './jobs';
import type { TestApp } from './app';
import { SEED, type SeedUser } from './tokens';
import request from 'supertest';

const FIXTURE = join(__dirname, '..', '..', '..', '..', 'packages', 'config-format', 'src', '__fixtures__', 'pkg');
export const DEV_VALUES = { CRM_BASE_URL: 'https://crm.dev.example.test' };

/** The fixture package as files: today's date as the day the rule takes effect (an apply takes no rule version that starts in the past). */
export function fixtureFiles(over: Record<string, (text: string) => string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(FIXTURE, p).split(sep).join('/')] = readFileSync(p, 'utf8');
    }
  };
  walk(FIXTURE);
  const today = new Date().toISOString().slice(0, 10);
  out['rules/late_fee/rule.yaml'] = out['rules/late_fee/rule.yaml']!.replace(/effectiveFrom: .*/, `effectiveFrom: ${today}`);
  for (const [path, f] of Object.entries(over)) out[path] = f(out[path] ?? '');
  return out;
}

export const filesOf = (m: PackageModel): Record<string, string> => {
  const model = JSON.parse(JSON.stringify(m)) as PackageModel;
  model.manifest = { name: 'plan-test', formatVersion: 1, minPlatformVersion: '1.0.0' };
  return Object.fromEntries(renderPackage(model));
};

export const planBody = (files: Record<string, string>, over: Partial<PlanRequest> = {}): PlanRequest => ({
  files,
  environment: { name: 'dev', values: DEV_VALUES, schedules: { run: [] }, allowedHosts: null, mocks: null },
  minPlatformVersion: '1.0.0',
  ...over,
});

export interface PlanWs {
  id: string;
  ctx(user?: SeedUser): TenantContext;
}

/** A workspace (alice owns, bob and carol are admins) whose environment is `dev`, set the only way it can be: by a signed-in person through the policy route. */
export async function newPlanWs(env = 'dev'): Promise<PlanWs> {
  const id = (await makeWorkspace('alice', { bob: 'admin', carol: 'admin', dave: 'member' })).id;
  const base: Record<string, string> = { alice: 'owner', bob: 'admin', carol: 'admin' };
  let seq = 0;
  const ctx = (user: SeedUser = 'alice'): TenantContext => ({ workspaceId: id, actor: { kind: 'user', userId: SEED.users[user], roles: [base[user] ?? 'member'], attributes: {} }, requestId: `req-cfg-plan-${id}-${++seq}` });
  if (env) expect((await as('alice').put(`/v1/workspaces/${id}/config/policy`).send({ environment: env })).status).toBe(200);
  return { id, ctx };
}

export const url = (w: { id: string }, path: string): string => `/v1/workspaces/${w.id}/config/${path}`;

/** One call as a session user or an API key (`{ key }`). */
export type Caller = SeedUser | { key: string; onBehalfOf?: string };
export function call(t: TestApp, who: Caller, method: 'get' | 'post' | 'put', path: string): request.Test {
  if (typeof who === 'string') return as(who)[method](path);
  const req = request(t.app.getHttpServer())[method](path).set('authorization', `Bearer ${who.key}`);
  return who.onBehalfOf ? req.set('x-on-behalf-of', who.onBehalfOf) : req;
}

export async function mintKey(w: { id: string }, scopes: ApiKeyScope[]): Promise<{ key: string; id: string }> {
  const r = await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${Math.random().toString(36).slice(2, 8)}`, scopes });
  expect(r.status).toBe(201);
  return r.body as { key: string; id: string };
}

/** Asks for a plan, lets the worker make it, and returns it. */
export async function makePlan(t: TestApp, w: { id: string }, body: PlanRequest, who: Caller = 'alice'): Promise<PlanDTO> {
  const r = await call(t, who, 'post', url(w, 'plans')).send(body);
  if (r.status !== 202) throw new Error(`plan refused ${r.status} ${JSON.stringify(r.body)}`);
  await drainQueue('wb_maintenance');
  const got = await call(t, who, 'get', url(w, `plans/${(r.body as { planId: string }).planId}`));
  expect(got.status).toBe(200);
  return got.body as PlanDTO;
}

export const approve = (t: TestApp, w: { id: string }, planId: string, who: Caller = 'bob') => call(t, who, 'post', url(w, `plans/${planId}/approve`)).send({});
export const deploy = (t: TestApp, w: { id: string }, body: Record<string, unknown>, who: Caller = 'alice') => call(t, who, 'post', url(w, 'deployments')).send(body);

export const planRow = async (id: string): Promise<{ status: string; result: Record<string, unknown> | null; request: Record<string, unknown> }> =>
  (await adminSql<{ status: string; result: Record<string, unknown> | null; request: Record<string, unknown> }>(`select status, result, request from public.config_plans where id = $1`, [id]))[0]!;

/** The entity kinds `scaledFiles` repeats, and the keys the fixture's copies of them are known by (each copy renames its own, so the references inside it follow). */
const REPEATED_DIRS = /^(tables|forms|functions|rules|workflows|reports|tests)\//;
const REPEATED_KEYS = ['car_handovers', 'fee_schemes', 'receive_form', 'odo_check', 'late_fee', 'car_handover', 'handovers_by_hub'];

/** The fixture package repeated `copies` times under new keys: a large synthetic package (about 24 changes per copy against an empty workspace). */
export function scaledFiles(copies: number): Record<string, string> {
  const base = fixtureFiles();
  const out: Record<string, string> = { ...base };
  for (let i = 1; i < copies; i++) {
    for (const [path, text] of Object.entries(base)) {
      if (!REPEATED_DIRS.test(path)) continue;
      let p = path;
      let t = text;
      for (const k of REPEATED_KEYS) {
        const re = new RegExp(`\\b${k}\\b`, 'g');
        p = p.replace(re, `${k}_${i}`);
        t = t.replace(re, `${k}_${i}`);
      }
      out[p] = t;
    }
  }
  return out;
}
