// Workspace configuration as code, task 21: the access before/after check of a plan. Fictional data only.
import { parsePackage, renderPackage, type PackageModel } from '@wb/config-format';
import { createTestApp, type TestApp } from '../support/app';
import { closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { approve, deploy, fixtureFiles, makePlan, newPlanWs, planBody, url, type PlanWs } from '../support/config-plan';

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

const modelOf = (): PackageModel => parsePackage(new Map(Object.entries(fixtureFiles()))).model;
const files = (m: PackageModel): Record<string, string> => Object.fromEntries(renderPackage(m));
const setSecret = async (w: PlanWs): Promise<void> => void expect((await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' })).status).toBe(200);

describe('[platform] [security] config plan: the access check', () => {
  test('a first plan lists what each role gains, and applied packages show later losses and unmask widening', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const first = await makePlan(t, w, planBody(fixtureFiles()));
    expect(first.findings.filter((f) => f.code === 'access_gain').length).toBeGreaterThan(0);
    expect(first.findings.some((f) => f.code === 'unmask_widened')).toBe(false);
    expect(first.blocked).toBe(false);
    expect((await approve(t, w, first.id)).status).toBe(200);
    const dep = await deploy(t, w, { planId: first.id });
    if (dep.status !== 201) throw new Error(`first apply ${dep.status} ${JSON.stringify(dep.body)}`);

    // removing the edit action of hub_manager on the table: losses, and the report says so without a value
    const loss = modelOf();
    loss.tables['car_handovers']!.access.grants.find((g) => g.role === 'hub_manager')!.actions = ['assign', 'view'];
    const lost = await makePlan(t, w, planBody(files(loss)));
    const losses = lost.findings.filter((f) => f.code === 'access_loss');
    expect(losses.length).toBeGreaterThan(0);
    expect(losses.every((f) => f.verdict === 'warns' && f.check === 'access' && f.objectId.startsWith('column:car_handovers.'))).toBe(true);
    expect(lost.blocked).toBe(false);

    // driver gains unmask_data and sees driver_phone masked: blocks
    const widen = modelOf();
    widen.roles['driver']!.permissions = ['unmask_data'];
    const widened = await makePlan(t, w, planBody(files(widen)));
    expect(widened.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unmask_widened', verdict: 'blocks', objectId: 'column:car_handovers.driver_phone' })]));
    expect(widened.blocked).toBe(true);
    expect(widened.reportMarkdown).toContain('unmask_widened');
  });
});
