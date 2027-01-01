import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiAs, freshWorkspace, KitAssertionError, loadFixtures, runApiKey, tableIdOf, teardown, testUsers } from '@wb/test-kit';
import { resetWorkerKit, workerKit } from '@wb/test-kit/worker';
import { expect, test } from '@wb/test-kit/fixtures';

// Needs a T1 stack, the kit settings in the env (WB_TEST_PKG_DIR, WB_TEST_OPS_URL, WB_TEST_RUNNER_EMAIL/PASSWORD,
// WB_SERVER_<ENV>) and the Sample Ops package. The data is fictional and lives in a temp dir this file writes.
const PKG = process.env.WB_TEST_PKG_DIR ?? '';
const SECRET_TITLE = 'Replace pump seal at the north depot';
const PHONE = '9000000008';

let tmp = '';
test.describe('[testing] test-kit fixtures @core', () => {
  test.beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'wb-kit-fixtures-'));
    mkdirSync(join(tmp, 'f'));
    writeFileSync(join(tmp, 'f', '01-sites.yaml'), `key: name\nrows:\n  - name: North depot\n    region: north\n`);
    writeFileSync(
      join(tmp, 'f', '02-work_orders.yaml'),
      `key: title\nrows:\n  - title: ${SECRET_TITLE}\n    site: { $link: sites/North depot }\n    customer_phone: "${PHONE}"\n`,
    );
    await freshWorkspace(PKG, { env: process.env.WB_TEST_ENV ?? 'dev' });
    await testUsers(['dispatcher', 'supervisor', 'finance', 'viewer']);
    process.env.WB_TEST_RUN_KEY = runApiKey() ?? '';
    resetWorkerKit();
    workerKit(); // configures the builders from run.json in this worker too
    await loadFixtures(join(tmp, 'f'));
  });
  test.afterAll(async () => {
    await teardown();
    resetWorkerKit();
    rmSync(tmp, { recursive: true, force: true });
  });

  test('asRole switches the actor', async ({ asRole, openTable, expectDenied }) => {
    await asRole('viewer');
    await openTable('work_orders');
    await expectDenied({ create: 'work_orders' });
    const page = await asRole('dispatcher');
    await openTable('work_orders');
    await expect(page.getByRole('button', { name: 'New row', exact: true })).toBeVisible();
  });

  test('openRecord finds a row by fixture key', async ({ asRole, openRecord, expectField }) => {
    await asRole('dispatcher');
    const rec = await openRecord('work_orders', SECRET_TITLE);
    expect(rec.rowId).toBeTruthy();
    await expectField('title', SECRET_TITLE);
  });

  test('fireTransition moves work_order to assigned, and expectState sees it', async ({ asRole, openRecord, fireTransition, expectState }) => {
    await asRole('dispatcher');
    await openRecord('work_orders', SECRET_TITLE);
    await fireTransition('assign');
    await expectState('assigned');
  });

  test('expectField failure message names the column and never the value', async ({ asRole, openRecord, expectField }) => {
    await asRole('dispatcher');
    await openRecord('work_orders', SECRET_TITLE);
    const err = await expectField('title', 'Some other title').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KitAssertionError);
    expect((err as Error).message).toContain('title');
    expect((err as Error).message).not.toContain(SECRET_TITLE);
    expect((err as Error).message).not.toContain('Some other title');
  });

  test('expectMasked passes for a dispatcher on customer_phone', async ({ asRole, openRecord, expectMasked }) => {
    await asRole('dispatcher');
    await openRecord('work_orders', SECRET_TITLE);
    await expectMasked('customer_phone');
  });

  test('expectMasked fails when the cell shows the full value', async ({ asRole, openRecord, expectMasked }) => {
    await asRole('supervisor');
    const rec = await openRecord('work_orders', SECRET_TITLE);
    const api = await apiAs('supervisor');
    await api.post(`/v1/tables/${await tableIdOf('work_orders')}/rows/${rec.rowId}/columns/customer_phone/unmask`, { reason: 'fixture check of the masked hook' });
    const err = await expectMasked('customer_phone').catch((e: unknown) => e);
    expect((err as KitAssertionError).code).toBe('not_masked');
  });

  test('expectDenied({ unmask }) passes for a viewer: no control, and the API refuses', async ({ asRole, openRecord, expectDenied }) => {
    await asRole('viewer');
    await openRecord('work_orders', SECRET_TITLE);
    await expectDenied({ unmask: 'customer_phone' });
  });

  test('expectDenied fails with denied_ui_only when the UI hides an allowed action', async ({ asRole, openRecord, expectDenied }) => {
    const page = await asRole('dispatcher');
    await openRecord('work_orders', SECRET_TITLE);
    await page.locator('[data-testid="record-actions"]').evaluate((el) => ((el as HTMLElement).style.display = 'none'));
    const err = await expectDenied({ transition: 'start' }).catch((e: unknown) => e);
    expect((err as KitAssertionError).code).toBe('denied_ui_only');
  });

  test('workspace(key) refuses a workspace this run did not create', async ({ workspace }) => {
    const err = await workspace('core').catch((e: unknown) => e);
    expect((err as KitAssertionError).code).toBe('unknown_workspace');
  });
});
