// Workspace configuration as code, task 18: canary values never leave a plan, a deployment, the audit log, a log line or an error. Fictional data only.
// A secret's value, a cell of a config row, a field's value and an environment value are planted. No plan or apply path reads a stored secret's value (the
// preflight only asks whether a secret is set), so the secret canary is searched for where it can flow: the thrown message of a check that echoes it; the others flow through the plan and the apply; plans are made, approved and applied, refused and
// failed; every place a plan or an apply writes or answers is searched for each canary. The stored request of a plan is the package as sent plus its environment values (non-credential placeholders; a credential is only a secret link) and is not searched.
import { Logger } from '@nestjs/common';
import { ConfigPlanService } from '../../src/modules/config/plan/config-plan.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { approve, call, deploy, fixtureFiles, makePlan, newPlanWs, planBody, url } from '../support/config-plan';
import { drainQueue } from '../support/jobs';

jest.setTimeout(300_000);

const CANARY = {
  secret: 'canary-secret-93f1a7c2d4e8',
  rowA: '4417731',
  rowB: '5528842',
  name: 'Canary Name 7731 Fee schemes',
  host: 'canary-host-5521.example.test',
  literal: 'sk_live_canary_9f3a8b7c_6d5e4f3a_2b1c0d9e_8f7a6b5c',
  check: 'canary-check-message-6602',
};

let t: TestApp;
let plans: ConfigPlanService;
beforeAll(async () => {
  t = await createTestApp();
  plans = t.app.get(ConfigPlanService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] [security] config leak canary', () => {
  test('canary values never appear in plan reports, deployments, audit, logs or errors', async () => {
    const logs: string[] = [];
    const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
    const con = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(keep as never));
    const seen: unknown[] = []; // what the routes answered, apart from the apply's own answer (it names the webhook endpoints it made)
    const w = await newPlanWs();
    const env = { name: 'dev', values: { CRM_BASE_URL: `https://${CANARY.host}` }, schedules: { run: [] as string[] }, allowedHosts: null, mocks: null };
    const withRows = (a: string, name?: string) =>
      fixtureFiles({
        'tables/fee_schemes/rows.yaml': (x) => x.replace('daily_fee: 900', `daily_fee: ${a}`),
        ...(name ? { 'tables/fee_schemes/table.yaml': (x: string) => x.replace('name: Fee schemes', `name: ${name}`) } : {}),
      });
    try {
      expect((await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: CANARY.secret })).status).toBe(200);

      // two plans in a row, both applied: the first adds, the second changes a cell, a name and nothing of the environment
      for (const files of [withRows(CANARY.rowA), withRows(CANARY.rowB, CANARY.name)]) {
        const plan = await makePlan(t, w, planBody(files, { environment: env }));
        expect(plan.blocked).toBe(false);
        seen.push(plan, (await call(t, 'alice', 'get', url(w, `plans/${plan.id}`))).body);
        seen.push((await approve(t, w, plan.id)).body);
        const done = await deploy(t, w, { planId: plan.id });
        expect(done.status).toBe(201);
        seen.push((await call(t, 'alice', 'get', url(w, `deployments/${done.body.id}`))).body);
      }
      // the second plan did change the cell and the name: by key and path only
      const last = (await adminSql<{ result: { changes: { kind: string; key: string; rows?: { changed: string[] }; fields?: string[] }[] } }>(`select result from public.config_plans where workspace_id = $1 order by created_at desc limit 1`, [w.id]))[0]!.result;
      expect(last.changes.find((c) => c.kind === 'table' && c.key === 'fee_schemes')?.fields).toEqual(expect.arrayContaining(['name']));

      // a literal credential in a connector: refused before anything is stored
      const before = Number((await adminSql<{ n: string }>(`select count(*)::text n from public.config_plans where workspace_id = $1`, [w.id]))[0]!.n);
      const bad = await call(t, 'alice', 'post', url(w, 'plans')).send(planBody(fixtureFiles({ 'connectors/crm/connector.yaml': (x) => x.replace('authConfig: {}', `authConfig:\n  token: ${CANARY.literal}`) }), { environment: env }));
      seen.push(bad.body);
      expect({ status: bad.status, reason: bad.body?.details?.reason }).toEqual({ status: 422, reason: 'literal_secret' });
      expect(Number((await adminSql<{ n: string }>(`select count(*)::text n from public.config_plans where workspace_id = $1`, [w.id]))[0]!.n)).toBe(before);

      // a placeholder with no value, and a check that throws with a canary in its message: the plans fail or block by code
      const unresolved = await makePlan(t, w, planBody(fixtureFiles(), { environment: { ...env, values: {} } }));
      seen.push(unresolved);
      expect(unresolved.findings.map((f) => f.code)).toContain('placeholder_unresolved');
      const off = plans.register({ name: 'thrower', run: async () => { throw new Error(`the check said ${CANARY.check} ${CANARY.secret}`); } });
      try {
        const failed = await makePlan(t, w, planBody(withRows(CANARY.rowA), { environment: env }));
        seen.push(failed);
        expect(failed.status).toBe('failed');
      } finally {
        off();
      }
    } finally {
      [...spies, ...con].forEach((s) => s.mockRestore());
    }

    const stored = JSON.stringify([
      await adminSql(`select status, result, target_hash from public.config_plans where workspace_id = $1`, [w.id]),
      await adminSql(`select * from public.config_deployments where workspace_id = $1`, [w.id]),
      seen,
    ]);
    const audit = JSON.stringify(await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [w.id]));
    const configAudit = JSON.stringify(await adminSql(`select action, data from public.audit_log where workspace_id = $1 and action like 'config.%'`, [w.id]));
    for (const [name, canary] of Object.entries(CANARY)) {
      // the table service the apply calls audits a table's own name as a UI rename does (a label, not a secret): that entry is the one place `name` may be; config's own entries never
      expect({ name, inStored: stored.includes(canary), inConfigAudit: configAudit.includes(canary), inAudit: name !== 'name' && audit.includes(canary), inLogs: logs.join('\n').includes(canary) }).toEqual({ name, inStored: false, inConfigAudit: false, inAudit: false, inLogs: false });
    }
    expect(stored.length).toBeGreaterThan(1000);
  });

  // HYG-F5 (CFG-T18 follow-up): the routes the test above does not call (diff, push, status, verify, watch, the deployment read and the apply's own answer),
  // with personal values (an email and a phone number) in a cell as well as a row value and a secret. Every answer, every stored plan and deployment, the
  // audit log and every log line is searched.
  test('diff, push, status, verify, watch and the apply answer never carry a record value, a secret or a personal value', async () => {
    const P = { email: 'rider.canary.8841@example.test', phone: '+91 90000 00018', cell: 'canary-note-77310', secret: 'canary-secret-b71c93d0e2f4' };
    const logs: string[] = [];
    const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
    const con = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(keep as never));
    const seen: unknown[] = [];
    const w = await newPlanWs();
    // a text column that is no row key, holding a personal value, an email, a phone and a plain note
    const withContacts = (a: string, b: string) =>
      fixtureFiles({
        'tables/fee_schemes/table.yaml': (x) => x.replace('  - key: grace_days', '  - key: contact\n    label: Contact\n    position: 4\n    type: text\n  - key: grace_days'),
        'tables/fee_schemes/rows.yaml': (x) => x.replace('scheme: slab_premium', `contact: "${a}"\n    scheme: slab_premium`).replace('scheme: slab_standard', `contact: "${b}"\n    scheme: slab_standard`),
      });
    try {
      expect((await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: P.secret })).status).toBe(200);
      // personal values in a cell: the diff and the plan only count and key them, and the apply refuses by path, never echoing the value
      const personal = withContacts(P.email, P.phone);
      seen.push((await call(t, 'alice', 'post', url(w, 'diff')).send(planBody(personal))).body);
      const risky = await makePlan(t, w, planBody(personal));
      seen.push(risky, (await approve(t, w, risky.id)).body);
      const refused = await deploy(t, w, { planId: risky.id });
      seen.push(refused.body);
      expect({ status: refused.status, code: refused.body?.code }).toEqual({ status: 422, code: 'validation_failed' });

      // a clean package applies: the answers of every other route are searched too
      const first = withContacts(P.cell, 'plain-note');
      const plan = await makePlan(t, w, planBody(first));
      seen.push(plan, (await approve(t, w, plan.id)).body);
      const applied = await deploy(t, w, { planId: plan.id });
      expect(applied.status).toBe(201);
      // the apply's own answer names the webhook endpoints it made (a token the caller is meant to see once); nothing else of it may carry a canary
      const { webhooks: _shown, ...answer } = applied.body as Record<string, unknown> & { webhooks?: unknown };
      seen.push(answer);
      const id = applied.body.id as string;
      seen.push((await call(t, 'alice', 'get', url(w, `deployments/${id}`))).body);
      seen.push((await call(t, 'alice', 'get', url(w, 'status'))).body);
      expect((await call(t, 'alice', 'post', url(w, 'verify')).send({ deploymentId: id })).status).toBe(202);
      await drainQueue('wb_maintenance');
      seen.push((await call(t, 'alice', 'get', url(w, `verify/${id}`))).body);
      seen.push((await call(t, 'alice', 'post', url(w, `deployments/${id}/watch`)).send({ forMinutes: 30 })).body);

      // a push of a changed cell: the plan, the deployment (or what is still needed) and the answer
      const pushed = await call(t, 'alice', 'post', url(w, 'push')).send(planBody(withContacts('plain-note', P.cell)));
      expect([200, 409]).toContain(pushed.status);
      seen.push(pushed.body);
    } finally {
      [...spies, ...con].forEach((s) => s.mockRestore());
    }
    const stored = JSON.stringify([
      await adminSql(`select status, result from public.config_plans where workspace_id = $1`, [w.id]),
      await adminSql(`select * from public.config_deployments where workspace_id = $1`, [w.id]),
    ]);
    const answers = JSON.stringify(seen);
    const configAudit = JSON.stringify(await adminSql(`select action, data from public.audit_log where workspace_id = $1 and action like 'config.%'`, [w.id]));
    for (const [name, canary] of Object.entries(P)) {
      expect({ name, inAnswers: answers.includes(canary), inStored: stored.includes(canary), inConfigAudit: configAudit.includes(canary), inLogs: logs.join('\n').includes(canary) }).toEqual({
        name,
        inAnswers: false,
        inStored: false,
        inConfigAudit: false,
        inLogs: false,
      });
    }
    expect(answers.length).toBeGreaterThan(1000);
  });
});
