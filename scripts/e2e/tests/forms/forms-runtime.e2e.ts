import { randomInt, randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { FormDTO, ModuleDTO, RowDTO, TableDTO } from '@wb/types';
import { encodeFilters, uuidv7 } from '@wb/types';
import { adminSql, closeAdminSql } from '../../support/db';
import { sampleEmail, sampleUser, signInSample, SAMPLE_OPS_TENANT } from '../../support/sample-ops';
import { envUrl } from '../../support/urls';

// The Sample Ops `site_onboarding` (on sites) and `visit_request` (on work_orders) forms at runtime in the ops drawer, which renders the
// FormRenderer. The package leaves the tables without a `createFormId`, so this suite points both at its form in beforeAll and restores
// the settings in afterAll. Every site it creates has a unique code and phone; they are archived in afterAll (rows have no hard delete,
// so the archived rows and their activity remain). The work order the last test creates is archived too. The directory the forms call
// (postcode, suppliers, licence) is the stack's mock origin, MOCKS_URL: scripts/mocks/routes/directory.mjs.

const WS = SAMPLE_OPS_TENANT.slug;
const MOCKS = envUrl('MOCKS_URL').replace(/\/+$/, '');

type Api = Awaited<ReturnType<typeof sampleUser>>;
type Settings = { createFormId?: string; editFormId?: string };
type Ref = { tableId: string; formId: string; versionId: string; before: Settings };

const refs: { sites?: Ref; visits?: Ref } = {};
/** Site codes this suite really created; archived in afterAll. */
const createdCodes: string[] = [];
const createdVisits: string[] = [];

async function tableIdOf(api: Api, key: string): Promise<string> {
  const modules = await api.get<ModuleDTO[]>(`/v1/workspaces/${WS}/modules`);
  for (const m of modules) for (const t of m.tables) if (t.key === key) return t.id;
  throw new Error(`table ${key} not found: is the Sample Ops seed complete?`);
}

async function useForm(api: Api, tableKey: string, formKey: string): Promise<Ref> {
  const tableId = await tableIdOf(api, tableKey);
  const form = (await api.get<FormDTO[]>(`/v1/workspaces/${WS}/forms`)).find((f) => f.key === formKey);
  if (!form?.publishedVersionId) throw new Error(`form ${formKey} is not published: is the Sample Ops package applied?`);
  const table = await api.get<TableDTO>(`/v1/tables/${tableId}`);
  const before = ((table as { settings?: Settings }).settings ?? {}) as Settings;
  await api.patch(`/v1/tables/${tableId}`, { settings: { ...before, createFormId: form.id } });
  return { tableId, formId: form.id, versionId: form.publishedVersionId, before };
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const api = await sampleUser('owner'); // settings and archive: the owner; the forms are filled in by the dispatcher
  refs.sites = await useForm(api, 'sites', 'site_onboarding');
  refs.visits = await useForm(api, 'work_orders', 'visit_request');
});

test.afterAll(async () => {
  const api = await sampleUser('owner');
  for (const code of createdCodes) {
    for (const row of await rowsByCode(api, refs.sites!.tableId, code).catch(() => [])) {
      await api.post(`/v1/tables/${refs.sites!.tableId}/rows/${row.id}/archive`, {}).catch((e) => console.warn(`archive ${code}: ${e}`));
    }
  }
  for (const id of createdVisits) await api.post(`/v1/tables/${refs.visits!.tableId}/rows/${id}/archive`, {}).catch((e) => console.warn(`archive visit ${id}: ${e}`));
  for (const r of [refs.sites, refs.visits]) if (r) await api.patch(`/v1/tables/${r.tableId}`, { settings: r.before });
  await closeAdminSql();
});

// ---- helpers -----------------------------------------------------------------------------------------------

const tableUrl = (id: string) => `/${WS}/t/${id}`;
const drawer = (page: Page) => page.getByRole('dialog', { name: 'New row' });
const fieldOf = (page: Page, key: string): Locator => drawer(page).locator(`#field-${key}`);
const stepNav = (page: Page) => drawer(page).getByRole('list', { name: 'Steps' });
const next = (page: Page) => drawer(page).getByRole('button', { name: 'Next', exact: true });
const back = (page: Page) => drawer(page).getByRole('button', { name: 'Back', exact: true });
const currentStep = (page: Page) => stepNav(page).locator('[aria-current=step]');
const licenceCheck = (page: Page) => drawer(page).locator('[data-verification="licence_verified"]');

const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(65 + randomInt(26))).join('');
/** A site code (ABC-1234 shape) no generated site holds: the generated ones carry none, this suite's start with ZZ. */
const newCode = () => `ZZ${letters(1)}-${String(randomInt(10000)).padStart(4, '0')}`;
/** A phone outside the generated sites' range (they start 0000). */
const newPhone = () => `+917${String(randomInt(1_000_000_000)).padStart(9, '0')}`;
/** Two letters and eight digits, never ending 0000 (that is the directory's "suspended" licence). */
// two letters and eight digits (the shape the directory mock accepts), never ending 0000 (that one is a suspended licence)
const newLicence = () => `${letters(2)}${String(randomInt(10_000)).padStart(4, '0')}${String(randomInt(9000) + 1000)}`;

async function openDrawer(page: Page, tableId: string): Promise<void> {
  await page.goto(tableUrl(tableId));
  await page.getByRole('button', { name: 'Add via form' }).click();
  await expect(drawer(page)).toBeVisible();
}

// Each pick waits for its popover to be gone: a popover still closing hands focus back to its own field, which closes
// the next field's popover as soon as it opens (its rows then vanish), or leaves two search boxes (Dec 2026, production builds).
async function pick(page: Page, key: string, option: RegExp | string): Promise<void> {
  await fieldOf(page, key).click();
  await page.getByRole('option', { name: option }).click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

async function fillDetails(page: Page, v: { code: string; phone: string; name?: string; postcode?: string }): Promise<void> {
  await fieldOf(page, 'site_code').fill(v.code);
  await fieldOf(page, 'name').fill(v.name ?? `E2E Site ${v.code}`);
  await fieldOf(page, 'contact_phone').fill(v.phone);
  if (v.postcode) await fieldOf(page, 'postal_code').fill(v.postcode);
}

async function verifyLicence(page: Page, licence: string): Promise<void> {
  await fieldOf(page, 'contact_licence_no').fill(licence);
  // the button is labelled by the field's label ("Licence check"), not its text: address it inside the widget
  await licenceCheck(page).locator('button').click();
  await expect(licenceCheck(page)).toHaveAttribute('data-state', 'verified');
}

/** Walks the three steps for a depot in the north and stops on the last step, ready to submit. */
async function fillOnboarding(page: Page, v: { code: string; phone: string; licence?: string }): Promise<void> {
  await fillDetails(page, v);
  await next(page).click();
  await verifyLicence(page, v.licence ?? newLicence());
  await next(page).click();
  await pick(page, 'region', /^north$/i);
  await pick(page, 'kind', /^depot$/i);
}

const rowsByCode = async (api: Api, tableId: string, code: string) => {
  const res = await api.get<{ rows: RowDTO[] }>(`/v1/tables/${tableId}/rows`, { limit: '5', filters: encodeFilters([{ column: 'site_code', op: 'eq', value: code }]) });
  return res.rows;
};

// ---- the site onboarding form --------------------------------------------------------------------------------

test.describe('[forms] site onboarding form at runtime @full', () => {
  test('steps layout moves forward and back keeping values', async ({ page }) => {
    test.setTimeout(120_000);
    await signInSample(page, 'dispatcher', 'ops');
    await openDrawer(page, refs.sites!.tableId);
    await expect(stepNav(page).getByRole('button')).toHaveText(['1Details', '2Contact', '3Placement']);
    await expect(currentStep(page)).toContainText('Details');
    const code = newCode();
    const phone = newPhone();

    // Next validates the step: the required fields block it
    await next(page).click();
    await expect(currentStep(page)).toContainText('Details');
    await expect(drawer(page).getByRole('alert').first()).toBeVisible();

    await fillDetails(page, { code, phone });
    await next(page).click();
    await expect(currentStep(page)).toContainText('Contact');
    const licence = newLicence();
    await fieldOf(page, 'contact_licence_no').fill(licence);

    await back(page).click();
    await expect(currentStep(page)).toContainText('Details');
    await expect(fieldOf(page, 'site_code')).toHaveValue(code);
    await expect(fieldOf(page, 'contact_phone')).toHaveValue(phone);
    await next(page).click();
    await expect(fieldOf(page, 'contact_licence_no')).toHaveValue(licence);
    await expect(drawer(page).getByText('Step 2 of 3')).toBeVisible();
  });

  test('a condition shows Partner only for partner sites and Lease end only for leased ones', async ({ page }) => {
    test.setTimeout(120_000);
    await signInSample(page, 'dispatcher', 'ops');
    await openDrawer(page, refs.sites!.tableId);
    await fillDetails(page, { code: newCode(), phone: newPhone() });
    await next(page).click();
    await verifyLicence(page, newLicence());
    await next(page).click();
    await expect(currentStep(page)).toContainText('Placement');

    await expect(fieldOf(page, 'partner')).toHaveCount(0);
    await expect(fieldOf(page, 'lease_end')).toHaveCount(0);
    await pick(page, 'kind', /^partner site$/i);
    await expect(fieldOf(page, 'partner')).toBeVisible();
    await expect(fieldOf(page, 'lease_end')).toHaveCount(0);
    await pick(page, 'kind', /^leased$/i);
    await expect(fieldOf(page, 'lease_end')).toBeVisible();
    await expect(fieldOf(page, 'partner')).toHaveCount(0);
    await pick(page, 'kind', /^depot$/i);
    await expect(fieldOf(page, 'partner')).toHaveCount(0);
    await expect(fieldOf(page, 'lease_end')).toHaveCount(0);
  });

  test('a form action fills the city from the postcode', async ({ page }) => {
    test.setTimeout(120_000);
    // the mock the action calls answers for this postcode (the stack's mock origin, not a hardcoded port)
    const known = await fetch(`${MOCKS}/directory/postcode?code=100001`);
    expect(known.status).toBe(200);
    expect(((await known.json()) as { city: string }).city).toBe('Northfield');

    await signInSample(page, 'dispatcher', 'ops');
    await openDrawer(page, refs.sites!.tableId);
    await fieldOf(page, 'postal_code').fill('100001');
    await expect(fieldOf(page, 'city_name')).toHaveValue('Northfield', { timeout: 15_000 });
    await expect(drawer(page).locator('[data-action-status=ok]').first()).toBeVisible();
    // another postcode replaces it
    await fieldOf(page, 'postal_code').fill('200001');
    await expect(fieldOf(page, 'city_name')).toHaveValue('Eastbrook', { timeout: 15_000 });
    // a malformed postcode is refused by the field's own rule
    await fieldOf(page, 'postal_code').fill('56');
    await fieldOf(page, 'site_code').click();
    await next(page).click();
    await expect(drawer(page).getByText('Enter a 6 digit postcode')).toBeVisible();
  });

  test('an API-sourced select lists the suppliers of the city from the mock', async ({ page }) => {
    test.setTimeout(120_000);
    const mock = (await (await fetch(`${MOCKS}/directory/suppliers?city=Northfield`)).json()) as { items: { id: string; name: string }[] };
    expect(mock.items.length).toBeGreaterThan(1);

    await signInSample(page, 'dispatcher', 'ops');
    await openDrawer(page, refs.sites!.tableId);
    await fillDetails(page, { code: newCode(), phone: newPhone(), postcode: '100001' });
    await expect(fieldOf(page, 'city_name')).toHaveValue('Northfield', { timeout: 15_000 });
    await next(page).click();
    await verifyLicence(page, newLicence());
    await next(page).click();

    await fieldOf(page, 'supplier').click();
    for (const s of mock.items) await expect(page.getByRole('option', { name: s.name })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Eastbrook Fixings' })).toHaveCount(0); // an Eastbrook supplier
    await page.getByRole('option', { name: mock.items[0]!.name }).click();
    await expect(fieldOf(page, 'supplier')).toContainText(mock.items[0]!.name);

    // the list follows the city: an Eastbrook postcode offers the Eastbrook supplier only
    await back(page).click();
    await back(page).click();
    await fieldOf(page, 'postal_code').fill('200001');
    await expect(fieldOf(page, 'city_name')).toHaveValue('Eastbrook', { timeout: 15_000 });
    await next(page).click();
    await next(page).click();
    await fieldOf(page, 'supplier').click();
    await expect(page.getByRole('option', { name: 'Eastbrook Fixings' })).toBeVisible();
    // the picked Northfield supplier stays ticked in the list (the value is kept); no other Northfield supplier is offered
    for (const s of mock.items.slice(1)) await expect(page.getByRole('option', { name: s.name })).toHaveCount(0);
    await expect(page.getByRole('option', { name: mock.items[0]!.name, selected: true })).toHaveCount(1);
  });

  test('the licence verification field verifies, and a tampered verified value is rejected by the server', async ({ page }) => {
    test.setTimeout(120_000);
    await signInSample(page, 'dispatcher', 'ops');
    await openDrawer(page, refs.sites!.tableId);
    await fillDetails(page, { code: newCode(), phone: newPhone() });
    await next(page).click();

    // nothing to verify yet; a licence the check does not know is reported on the field
    await expect(licenceCheck(page).locator('button')).toBeDisabled();
    await fieldOf(page, 'contact_licence_no').fill('XX123');
    await licenceCheck(page).locator('button').click();
    await expect(licenceCheck(page)).toHaveAttribute('data-state', 'failed');
    await expect(licenceCheck(page)).toContainText('Licence could not be verified'); // the operation's configured errorMessage (the mock's own reason is not shown)
    const licence = newLicence();
    await verifyLicence(page, licence);
    await expect(licenceCheck(page)).toContainText('Verified');
    // changing the number afterwards clears the verification (the server would reject it)
    await fieldOf(page, 'contact_licence_no').fill(newLicence());
    await expect(licenceCheck(page)).toHaveAttribute('data-state', 'idle');
    await expect(licenceCheck(page).locator('button')).toBeEnabled();

    // server side: submissions made straight against the rows path with a forged or mismatched verification
    const api = await sampleUser('dispatcher');
    const real = await api.post<{ ok: boolean; call_id?: string }>('/v1/integrations/execute', {
      workspace_id: SAMPLE_OPS_TENANT.id,
      operation: 'site_directory.check_licence',
      inputs: { licence_no: licence },
      context: 'verification',
    });
    expect(real.ok).toBe(true);
    const base = () => ({ site_code: newCode(), name: 'E2E Forged', contact_phone: newPhone(), region: 'north', kind: 'depot', contact_licence_no: licence });
    const submit = async (values: Record<string, unknown>) => {
      try {
        await api.post(`/v1/tables/${refs.sites!.tableId}/rows`, { id: uuidv7(), values, formVersionId: refs.sites!.versionId });
        return null;
      } catch (e) {
        return e as { status: number; code: string; details?: { errors?: Record<string, string> } };
      }
    };
    const forged = await submit({ ...base(), licence_verified: { call_id: randomUUID(), ok: true, at: new Date().toISOString() } });
    expect(forged?.status).toBe(422);
    expect(forged?.code).toBe('invalid_form');
    expect(forged?.details?.errors).toHaveProperty('licence_verified');
    // a genuine verification of a different number does not cover this one
    const mismatch = await submit({ ...base(), contact_licence_no: newLicence(), licence_verified: { call_id: real.call_id, ok: true, at: new Date().toISOString() } });
    expect(mismatch?.status).toBe(422);
    expect(mismatch?.details?.errors).toHaveProperty('licence_verified');
    // not verified at all
    const missing = await submit(base());
    expect(missing?.status).toBe(422);
    expect(missing?.details?.errors).toHaveProperty('licence_verified');
  });

  test('per-field server errors are shown on the fields (duplicate phone and site code); a malformed site code is refused client-side', async ({ page }) => {
    test.setTimeout(180_000);
    const api = await sampleUser('dispatcher');
    // a site to collide with: the generated ones carry no code or contact phone
    const takenCode = newCode();
    const takenPhone = newPhone();
    await api.post(`/v1/tables/${refs.sites!.tableId}/rows`, { id: uuidv7(), values: { site_code: takenCode, name: `E2E Taken ${takenCode}`, contact_phone: takenPhone, region: 'north' } });
    createdCodes.push(takenCode);

    await signInSample(page, 'dispatcher', 'ops');
    await openDrawer(page, refs.sites!.tableId);
    // a site code that breaks the column's pattern is refused on the field before anything is sent
    await fillDetails(page, { code: 'bad1', phone: newPhone() });
    await next(page).click();
    await expect(currentStep(page)).toContainText('Details');
    await expect(drawer(page).getByText('Site code like ABC-1234')).toBeVisible();

    // a taken phone and a taken site code come back from the server and land on their fields, on their step
    await fieldOf(page, 'site_code').fill(takenCode);
    await fieldOf(page, 'contact_phone').fill(takenPhone);
    await next(page).click();
    await verifyLicence(page, newLicence());
    await next(page).click();
    await pick(page, 'region', /^north$/i);
    await pick(page, 'kind', /^depot$/i);
    await drawer(page).getByRole('button', { name: 'Add site' }).click();
    await expect(currentStep(page)).toContainText('Details'); // jumped to the first step with an error
    await expect(drawer(page).locator('[data-field=field-contact_phone]').getByRole('alert')).toContainText('Already used');
    await expect(drawer(page).locator('[data-field=field-site_code]').getByRole('alert')).toContainText('Already used');
    await expect(drawer(page)).toBeVisible(); // nothing was created

    // fixing both and submitting again works (the drawer keeps what was typed)
    const code = newCode();
    await fieldOf(page, 'site_code').fill(code);
    await fieldOf(page, 'contact_phone').fill(newPhone());
    await next(page).click();
    await next(page).click();
    await drawer(page).getByRole('button', { name: 'Add site' }).click();
    await expect(drawer(page)).toHaveCount(0, { timeout: 30_000 });
    createdCodes.push(code);
    expect(await rowsByCode(api, refs.sites!.tableId, code)).toHaveLength(1);
  });

  test('submitting creates the site with the dispatcher as creator and the form values', async ({ page }) => {
    test.setTimeout(180_000);
    const [dispatcher] = await adminSql<{ id: string }>('select id from identity.users where email = $1', [sampleEmail('dispatcher')]);
    expect(dispatcher?.id).toBeTruthy();
    const code = newCode();
    const phone = newPhone();
    const licence = newLicence();

    await signInSample(page, 'dispatcher', 'ops');
    await openDrawer(page, refs.sites!.tableId);
    await fillOnboarding(page, { code, phone, licence });
    await drawer(page).getByRole('button', { name: 'Add site' }).click();
    await expect(drawer(page)).toHaveCount(0, { timeout: 30_000 });
    createdCodes.push(code);

    const api = await sampleUser('owner');
    const rows = await rowsByCode(api, refs.sites!.tableId, code);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.createdBy).toBe(dispatcher!.id);
    expect(row.values.contact_phone).toBe(phone);
    expect(row.values.contact_licence_no).toBe(licence);
    expect(row.values.kind).toBe('depot');
    expect(row.values.region).toBe('north');
    // run-local fields (the postcode, the verification) are not stored as columns
    expect(row.values).not.toHaveProperty('licence_verified');
    expect(row.values).not.toHaveProperty('postal_code');
  });
});

// ---- the visit request form ----------------------------------------------------------------------------------

test.describe('[forms] visit request form at runtime @full', () => {
  test('priority switches the visible fields (asset, scheduled, hours expected), and the visit starts in Open', async ({ page }) => {
    test.setTimeout(180_000);
    await signInSample(page, 'dispatcher', 'ops');
    await openDrawer(page, refs.visits!.tableId);
    const shown = async (expected: { asset: boolean; scheduled_at: boolean; labour_hours: boolean }) => {
      for (const [k, on] of Object.entries(expected)) await expect(fieldOf(page, k), k).toHaveCount(on ? 1 : 0);
    };
    await expect(fieldOf(page, 'title')).toBeVisible();
    await expect(fieldOf(page, 'priority')).toBeVisible();
    await shown({ asset: false, scheduled_at: false, labour_hours: false });

    await pick(page, 'priority', /^high$/i);
    await shown({ asset: true, scheduled_at: false, labour_hours: false });
    await pick(page, 'priority', /^low$/i);
    await shown({ asset: false, scheduled_at: true, labour_hours: false });
    await pick(page, 'priority', /^normal$/i);
    await shown({ asset: false, scheduled_at: false, labour_hours: true });
    // a choice archived in the column ("Urgent (legacy)") is not offered by the form
    await fieldOf(page, 'priority').click();
    await expect(page.getByRole('option', { name: /urgent/i })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // the visit is created in the workflow's initial state, by the dispatcher
    const [dispatcher] = await adminSql<{ id: string }>('select id from identity.users where email = $1', [sampleEmail('dispatcher')]);
    const title = `E2E visit ${letters(6)}`;
    await fieldOf(page, 'title').fill(title);
    const dispatcherApi = await sampleUser('dispatcher');
    const site = await dispatcherApi.get<{ rows: RowDTO[] }>(`/v1/tables/${refs.sites!.tableId}/rows`, { limit: '1' });
    const siteTitle = String(site.rows[0]!.values.name);
    await fieldOf(page, 'site').click();
    await page.getByPlaceholder('Type to search…').fill(siteTitle);
    await page.getByRole('option', { name: siteTitle, exact: true }).click();
    await expect(page.getByPlaceholder('Type to search…')).toHaveCount(0);
    await fieldOf(page, 'labour_hours').fill('2');
    await drawer(page).getByRole('button', { name: 'Request visit' }).click();
    await expect(drawer(page)).toHaveCount(0, { timeout: 30_000 });

    const api = await sampleUser('owner');
    const found = await api.get<{ rows: RowDTO[] }>(`/v1/tables/${refs.visits!.tableId}/rows`, { limit: '5', filters: encodeFilters([{ column: 'title', op: 'eq', value: title }]) });
    expect(found.rows).toHaveLength(1);
    const row = found.rows[0]!;
    createdVisits.push(row.id);
    expect(row.createdBy).toBe(dispatcher!.id);
    expect(row.values.status).toBe('open'); // the work_order workflow's initial state
    expect(row.values.priority).toBe('normal');
  });
});
