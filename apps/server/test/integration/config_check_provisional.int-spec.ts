// Workspace configuration as code, SP-REQ-2: the provisional-rows check runs as part of a plan. Fictional data only.
import { createTestApp, type TestApp } from '../support/app';
import { closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { fixtureFiles, makePlan, newPlanWs, planBody, url } from '../support/config-plan';

jest.setTimeout(300_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

/** The fixture package whose `fee_schemes` table carries a `provisional` checkbox, set on one of its two rows. */
const tagged = (): Record<string, string> =>
  fixtureFiles({
    'tables/fee_schemes/table.yaml': (s) => `${s.trimEnd()}\n  - key: provisional\n    label: Provisional\n    position: 4\n    type: checkbox\n`,
    'tables/fee_schemes/rows.yaml': (s) => s.replace('scheme: slab_premium', 'provisional: true\n    scheme: slab_premium'),
  });

describe('[platform] [security] config plan: the provisional check', () => {
  test('a row tagged provisional only warns in dev and blocks the plan in prod', async () => {
    for (const [env, verdict, blocked] of [['dev', 'warns', false], ['prod', 'blocks', true]] as const) {
      const w = await newPlanWs(env);
      expect((await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' })).status).toBe(200);
      const plan = await makePlan(t, w, planBody(tagged(), { environment: { ...planBody({}).environment, name: env } }));
      const f = plan.findings.filter((x) => x.code === 'provisional_rows');
      expect(f).toEqual([expect.objectContaining({ check: 'provisional', verdict, objectId: 'rows:fee_schemes', count: 1, recordKeys: ['slab_premium'] })]);
      expect(plan.blocked).toBe(blocked);
    }
  });
});
