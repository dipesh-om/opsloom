import { expect, test } from '@playwright/test';
import {
  encodeFilters,
  PlatformHttpError,
  type ColumnDTO,
  type ExplainResult,
  type FacetResult,
  type FilterClause,
  type ListRowsResult,
  type ModuleDTO,
  type MyAccessDTO,
  type RowDTO,
  type RowDetailDTO,
  type TableDTO,
} from '@wb/types';
import { appUrl } from '../../support/auth';
import { header, headerLabels, selectView } from '../../support/grid';
import { sampleEmail, sampleUser, signInSample, SAMPLE_OPS_TENANT, type SampleRole } from '../../support/sample-ops';

// The same access in every app, as the people of the Sample Ops workspace (scripts/seed/sample-ops/identity.mjs; the package is
// examples/sample-ops). Almost everything reads and asserts. Writes are refusals only: a write that is wrongly allowed is put back
// at once (writeRefusal), and the transition checks use `dryRun`, so nothing here edits a shared row for good.
//
// Conventions of the platform this file relies on: a hidden column is absent from `RowDTO.values`; `GET /v1/tables/:id/my-access`
// lists a level for every column the subject sees (a column with no entry is treated as hidden); a table the subject holds no `view`
// on answers 404; `GET /v1/tables/:id/rows/:rowId` carries `access` (only a hidden state lock shows in it; a read lock is enforced on write) and `statuses[].available`.
//
// Rows are looked up by a filter and a page of 50, never read whole: a T2 stack holds 30,000 work orders.

const WS = SAMPLE_OPS_TENANT.slug;
type Api = Awaited<ReturnType<typeof sampleUser>>;
type Level = 'hidden' | 'read' | 'edit';

// --- platform helpers --------------------------------------------------------------------------------------

const as = (u: SampleRole): Promise<Api> => sampleUser(u);

const tableIds = new Map<string, string>();
async function tid(key: string): Promise<string> {
  if (tableIds.size === 0) {
    const mods = await (await as('owner')).get<ModuleDTO[]>(`/v1/workspaces/${WS}/modules`);
    for (const m of mods) for (const t of m.tables) tableIds.set(t.key, t.id);
  }
  const id = tableIds.get(key);
  if (!id) throw new Error(`table ${key} not found: is the Sample Ops seed complete?`);
  return id;
}

const tables = new Map<string, Promise<TableDTO>>();
/** The full table (all columns) as the owner, who sees every column. */
function tableOf(key: string): Promise<TableDTO> {
  let p = tables.get(key);
  if (!p) tables.set(key, (p = (async () => (await as('owner')).get<TableDTO>(`/v1/tables/${await tid(key)}`))()));
  return p;
}
const col = async (table: string, key: string): Promise<ColumnDTO> => {
  const c = (await tableOf(table)).columns.find((x) => x.key === key);
  if (!c) throw new Error(`column ${table}.${key} not found`);
  return c;
};

/** A page (50 rows) the subject can see, with the total they can see. */
async function page(u: SampleRole, table: string, filters: FilterClause[] = [], viewAs?: string, limit = 50): Promise<ListRowsResult> {
  return (await as(u)).get<ListRowsResult>(`/v1/tables/${await tid(table)}/rows`, {
    limit: String(limit),
    ...(filters.length ? { filters: encodeFilters(filters) } : {}),
    ...(viewAs ? { viewAs } : {}),
  });
}
const rows = async (u: SampleRole, table: string, filters: FilterClause[] = [], viewAs?: string): Promise<RowDTO[]> => (await page(u, table, filters, viewAs)).rows;
const totalOf = async (u: SampleRole, table: string, filters: FilterClause[] = []): Promise<number> => (await page(u, table, filters, undefined, 1)).total;

/** The HTTP status of a refused call (the call must be refused). */
async function refusal(fn: () => Promise<unknown>): Promise<number> {
  let ok: unknown;
  try {
    ok = await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PlatformHttpError);
    return (e as PlatformHttpError).status;
  }
  throw new Error(`expected the call to be refused, but it succeeded (${JSON.stringify(ok)?.slice(0, 120)})`);
}

const myAccess = async (u: SampleRole, table: string): Promise<MyAccessDTO> => (await as(u)).get<MyAccessDTO>(`/v1/tables/${await tid(table)}/my-access`);
const levelOf = (access: { columns: Record<string, Level> }, c: ColumnDTO): Level => access.columns[c.id] ?? access.columns[c.key] ?? 'hidden';
/** Keys of the table's non-system columns, with the level the subject holds on each. */
async function levels(access: MyAccessDTO, table: string): Promise<Record<string, Level>> {
  const out: Record<string, Level> = {};
  for (const c of (await tableOf(table)).columns) if (!c.isSystem) out[c.key] = levelOf(access, c);
  return out;
}
const editable = (l: Record<string, Level>) => Object.keys(l).filter((k) => l[k] === 'edit').sort();
const shown = (l: Record<string, Level>) => Object.keys(l).filter((k) => l[k] !== 'hidden').sort();

const detail = async (u: SampleRole, table: string, rowId: string): Promise<RowDetailDTO> => (await as(u)).get<RowDetailDTO>(`/v1/tables/${await tid(table)}/rows/${rowId}`);
/** A link cell reads as {id, title} and is written as the id. */
const writeShape = (v: unknown): unknown => (v && typeof v === 'object' && 'id' in v ? (v as { id: string }).id : v);
/** A different value of the same shape, so it still passes validation: a number +1; a string with its last digit (else its last letter) moved by one; a datetime a day on. */
function changedValue(v: unknown): unknown {
  if (typeof v === 'number') return v + 1;
  if (typeof v === 'string') {
    const asDate = Date.parse(v);
    if (/^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(asDate)) return new Date(asDate + 86_400_000).toISOString();
    const i = Math.max(...[...v].map((ch, n) => (/\d/.test(ch) ? n : -1)));
    if (i >= 0) return v.slice(0, i) + String((Number(v[i]) + 1) % 10) + v.slice(i + 1);
    const j = Math.max(...[...v].map((ch, n) => (/[a-y]/i.test(ch) ? n : -1)));
    if (j >= 0) return v.slice(0, j) + String.fromCharCode(v.charCodeAt(j) + 1) + v.slice(j + 1);
    return `${v}x`;
  }
  if (typeof v === 'boolean') return !v;
  throw new Error(`no changed value for ${JSON.stringify(v)}: pass one to writeRefusal`);
}
/** The refusal of changing a column's value on a row (state locks are enforced on write, not shown in `detail().access`). A lock blocks only a value
 * that changes: writing the current value back is allowed, so this writes a different one. These are shared seed rows: a write that is wrongly allowed
 * is put back (as the owner, who manages every table, so no lock stops the restore) before the test fails. */
async function writeRefusal(u: SampleRole, table: string, d: RowDetailDTO, key: string, next?: unknown): Promise<{ status: number; code: string }> {
  const before = writeShape(d.row.values[key]);
  const path = `/v1/tables/${await tid(table)}/rows/${d.row.id}`;
  let written: RowDTO;
  try {
    written = await (await as(u)).patch<RowDTO>(path, { values: { [key]: next ?? changedValue(before) }, expectedVersion: d.row.version });
  } catch (e) {
    expect(e).toBeInstanceOf(PlatformHttpError);
    return { status: (e as PlatformHttpError).status, code: (e as PlatformHttpError).code };
  }
  await (await as('owner')).patch(path, { values: { [key]: before }, expectedVersion: written.version });
  throw new Error(`expected the write of ${table}.${key} to be refused, but it succeeded (the old value is put back)`);
}
const offered = (d: RowDetailDTO): string[] => d.statuses.flatMap((s) => s.available.map((a) => a.key));
const runIdOf = (d: RowDetailDTO): string => {
  const run = d.statuses.find((s) => s.run)?.run;
  if (!run) throw new Error(`row ${d.row.id} has no run`);
  return run.id;
};
/** What `key` would do to the row's run for `u`, without committing: the HTTP status (200 allowed). */
async function dryRun(u: SampleRole, d: RowDetailDTO, key: string): Promise<number> {
  try {
    await (await as(u)).post(`/v1/runs/${runIdOf(d)}/transitions/${key}`, { input: {}, dryRun: true });
    return 200;
  } catch (e) {
    expect(e).toBeInstanceOf(PlatformHttpError);
    return (e as PlatformHttpError).status;
  }
}

const statusIs = (...value: string[]): FilterClause => ({ column: 'status', op: 'in', value });
/** The first row of `table` the subject sees in `status`, or throws. */
async function rowIn(u: SampleRole, table: string, ...status: string[]): Promise<RowDTO> {
  const found = (await rows(u, table, [statusIs(...status)]))[0];
  if (!found) throw new Error(`${u} sees no ${table} row in ${status.join('/')}: is the Sample Ops seed complete?`);
  return found;
}

const gridUrl = async (table: string) => `${appUrl('ops')}/${WS}/t/${await tid(table)}`;
const columnLabel = async (table: string, key: string) => (await col(table, key)).label;

// Hidden from the finance person: the customer's phone (tables/work_orders/access.yaml).
const FINANCE_HIDDEN = ['customer_phone'];

test.describe('[access] the same access in every app @full', () => {
  test('technician: hours and schedule lock as a job advances (state lock); no invoice offered, refused if forced', async () => {
    test.setTimeout(180_000);
    // the package's state locks (workflows/work_order/workflow.yaml): labour_hours is read-only from done, scheduled_at from in_progress
    const started = await rowIn('technician', 'work_orders', 'in_progress');
    const startedAccess = (await detail('technician', 'work_orders', started.id)).access;
    expect(levelOf(startedAccess, await col('work_orders', 'labour_hours')), 'hours while in progress').toBe('edit');
    const assigned = await rowIn('technician', 'work_orders', 'assigned');
    expect(levelOf((await detail('technician', 'work_orders', assigned.id)).access, await col('work_orders', 'scheduled_at')), 'schedule while assigned').toBe('edit');

    // the lock shows on write: a done job's hours and a started job's schedule are refused for the technician
    const done = await rowIn('technician', 'work_orders', 'done');
    const doneDetail = await detail('technician', 'work_orders', done.id);
    expect(await writeRefusal('technician', 'work_orders', doneDetail, 'labour_hours'), 'hours once done').toEqual({ status: 403, code: 'state_locked' });
    expect(await writeRefusal('technician', 'work_orders', await detail('technician', 'work_orders', started.id), 'scheduled_at'), 'schedule once started').toEqual({ status: 403, code: 'state_locked' });

    // a done job waits for finance: the technician is never offered `invoice`, and forcing it is refused (403) and never commits
    expect(offered(doneDetail)).not.toContain('invoice');
    expect(await dryRun('technician', doneDetail, 'invoice')).toBe(403);
    for (const r of (await rows('technician', 'work_orders', [statusIs('in_progress', 'done')])).slice(0, 25)) expect(offered(await detail('technician', 'work_orders', r.id)), r.displayId).not.toContain('invoice');
  });

  test('technician: only the sites of their own region; cannot create a site or a work order, starts no workflow', async () => {
    const mine = await rows('technician', 'sites');
    expect(mine.length).toBeGreaterThan(0);
    for (const r of mine) expect(r.values.region, r.displayId).toBe('north');
    expect(await totalOf('technician', 'sites')).toBeLessThan(await totalOf('owner', 'sites'));
    for (const t of ['sites', 'work_orders']) expect((await myAccess('technician', t)).actions, `${t} create`).not.toContain('create');
    expect((await myAccess('technician', 'work_orders')).startable, 'nothing to start').toEqual([]);
    // the dispatcher plans: creates both and may start the work order workflow
    for (const t of ['sites', 'work_orders']) expect((await myAccess('dispatcher', t)).actions, `${t} create (dispatcher)`).toContain('create');
    expect((await myAccess('dispatcher', 'work_orders')).startable.length, 'the dispatcher starts the work order workflow').toBeGreaterThan(0);
  });

  test('finance: the customer phone is absent from rows, access and the grid; other columns stay; module access applies to the rest', async ({ page: pw }) => {
    const seen = await rows('finance', 'work_orders');
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) for (const k of FINANCE_HIDDEN) expect(Object.keys(r.values), `${r.displayId} ${k}`).not.toContain(k);
    const lv = await levels(await myAccess('finance', 'work_orders'), 'work_orders');
    for (const k of FINANCE_HIDDEN) expect(lv[k] ?? 'hidden', k).toBe('hidden');
    expect(lv.title, 'a column finance keeps').not.toBe('hidden');
    // control: the owner's rows do carry it
    expect(Object.keys((await rows('owner', 'work_orders'))[0]!.values)).toContain('customer_phone');

    // UI: the work orders grid shows no Customer phone column, and does show the title (so the absence is not a blank page)
    await signInSample(pw, 'finance', 'ops');
    await pw.goto(await gridUrl('work_orders'));
    await expect(header(pw, await columnLabel('work_orders', 'title')).first()).toBeVisible();
    const labels = await headerLabels(pw);
    for (const k of FINANCE_HIDDEN) expect(labels, k).not.toContain(await columnLabel('work_orders', k));
  });

  test('technician: only the jobs assigned to them; a foreign row id is 404; the status facet leaves the rest out and the CSV export is refused; the approver manages through a lock', async ({ page: pw }) => {
    test.setTimeout(180_000);
    const ownerTotal = await totalOf('owner', 'work_orders');
    const mineTotal = await totalOf('technician', 'work_orders');
    expect(mineTotal, 'the technician sees some of the work orders').toBeGreaterThan(0);
    expect(mineTotal, 'but not all').toBeLessThan(ownerTotal);
    const open = await rowIn('owner', 'work_orders', 'open'); // an open work order has no technician yet: it is not theirs
    expect(await refusal(() => detail('technician', 'work_orders', open.id))).toBe(404);

    // facets (the filter popover's source): no `open` among the statuses of what they see
    const technician = await as('technician');
    const wo = await tid('work_orders');
    const facet = (await technician.get<FacetResult>(`/v1/tables/${wo}/facets/${(await col('work_orders', 'status')).id}`)).values.map((v) => String(v.value ?? v.label).toLowerCase());
    expect(facet.length, 'some statuses').toBeGreaterThan(0);
    expect(facet).not.toContain('open');

    // no CSV export for the technician: the work orders grant (tables/work_orders/access.yaml) carries no `export` action
    expect(await refusal(() => technician.getBlob(`/v1/tables/${wo}/export`, {}))).toBe(403);

    // manage: the approver (a workspace admin) edits a column the done state locks for the technician (the lock is bypassed for a manager)
    const done = await rowIn('technician', 'work_orders', 'done');
    const approverSees = await detail('approver', 'work_orders', done.id);
    expect(approverSees.access.canManage, 'manage on work orders').toBe(true);
    expect(levelOf(approverSees.access, await col('work_orders', 'labour_hours')), 'a state-locked column for the manager').toBe('edit');

    // UI: the grid lists no Open work order
    await signInSample(pw, 'technician', 'ops');
    await pw.goto(await gridUrl('work_orders'));
    await selectView(pw, 'My jobs'); // the default view is Open work orders, which the technician's row scope leaves empty
    await expect(pw.getByRole('grid')).toBeVisible();
    await expect(pw.locator('[role=row][data-row-id]').first()).toBeVisible();
    for (const cell of await pw.locator('[role=row][data-row-id] [data-column="status"]').allInnerTexts()) expect(cell.trim()).not.toMatch(/^open$/i);
  });

  test('start rights: the dispatcher starts the work order workflow, the supervisor and the technician do not (previewed as roles too)', async () => {
    // moved: that a role may start a workflow only when a condition on the new record holds, and is refused another record, is proven
    // by apps/server/test/integration/access_workflows.int-spec.ts:134 (start_condition over the input: 10 starts, 5000 is cannot_start, and `startable` follows)
    const owner = await as('owner');
    const wo = await tid('work_orders');
    const startable = async (roleKey: string) => (await owner.post<ExplainResult>(`/v1/tables/${wo}/explain`, { as: { roleKey } })).access.startable;
    expect((await startable('dispatcher')).length, 'dispatcher').toBeGreaterThan(0);
    expect(await startable('supervisor'), 'supervisor').toEqual([]);
    expect(await startable('technician'), 'technician').toEqual([]);
    expect((await myAccess('supervisor', 'work_orders')).startable, 'the supervisor person').toEqual([]);
  });

  test('dispatcher: edits the schedule only until the job starts, and the priority only while the job is open; is offered Assign on an open job and nothing once it is done', async () => {
    test.setTimeout(180_000);
    const schedule = await col('work_orders', 'scheduled_at');
    const hours = await col('work_orders', 'labour_hours');
    const open = await rowIn('dispatcher', 'work_orders', 'open');
    const openDetail = await detail('dispatcher', 'work_orders', open.id);
    expect(offered(openDetail), 'an open job').toContain('assign');
    expect(levelOf(openDetail.access, schedule), 'schedule of an open job').toBe('edit');
    const priority = await col('work_orders', 'priority');
    expect(levelOf(openDetail.access, priority), 'priority of an open job').toBe('edit');
    const started = await rowIn('dispatcher', 'work_orders', 'in_progress');
    const startedDetail = await detail('dispatcher', 'work_orders', started.id);
    expect(offered(startedDetail), 'a started job').not.toContain('assign');
    expect(await writeRefusal('dispatcher', 'work_orders', startedDetail, 'scheduled_at'), 'schedule once started').toEqual({ status: 403, code: 'state_locked' });
    const other = (d: RowDetailDTO) => (writeShape(d.row.values.priority) === 'low' ? 'normal' : 'low');
    expect(await writeRefusal('dispatcher', 'work_orders', startedDetail, 'priority', other(startedDetail)), 'priority once started').toEqual({ status: 403, code: 'state_locked' });
    const done = await detail('dispatcher', 'work_orders', (await rowIn('dispatcher', 'work_orders', 'done')).id);
    expect(await writeRefusal('dispatcher', 'work_orders', done, 'priority', other(done)), 'priority once done').toEqual({ status: 403, code: 'state_locked' });
    expect(offered(done), 'a done job').not.toContain('assign');
    expect(await writeRefusal('dispatcher', 'work_orders', done, 'labour_hours'), 'hours once done').toEqual({ status: 403, code: 'state_locked' });
  });

  test('create scope over a value, and a transition offered only on some records: proven by integration specs', async () => {
    // moved: a role may create a row with one value of a column and is refused another (403 row_scope, nothing added):
    //   apps/server/test/integration/rows_create_scope_value.int-spec.ts:25 (a real create scope; an admin is not bound by it; its neighbour rows_access_hooks.int-spec.ts:108 refuses every create)
    // moved: a transition is offered on some records and not on others (the condition decides, and the batched list agrees):
    //   apps/server/test/integration/access_workflows.int-spec.ts:194 (transition_condition) and available_batch.int-spec.ts:184 (each check is
    //   available to some reader on some run and refused to another)
    // what stays here: the same two facts on this package's own rows, as far as it has them: only the dispatcher is offered Assign, and only on open jobs
    const open = await detail('dispatcher', 'work_orders', (await rowIn('dispatcher', 'work_orders', 'open')).id);
    expect(offered(open)).toContain('assign');
    expect(offered(await detail('supervisor', 'work_orders', open.row.id)), 'the supervisor sees the same job and is not offered Assign').not.toContain('assign');
  });

  test('finance: is offered Invoice on a done job, not on an invoiced one; hours read-only, title editable; an invoice amount locks once approved; sees every invoice', async () => {
    test.setTimeout(180_000);
    const done = await detail('finance', 'work_orders', (await rowIn('finance', 'work_orders', 'done')).id);
    // a transition check, never committed: finance may invoice a done job, the technician may not
    expect(await dryRun('finance', done, 'invoice'), 'finance invoices a done job').toBe(200);
    // a done job in the technician's own scope (so the refusal is the transition check, 403, and not an out-of-scope 404)
    const ownDone = await detail('technician', 'work_orders', (await rowIn('technician', 'work_orders', 'done')).id);
    expect(await dryRun('technician', ownDone, 'invoice'), 'the technician is refused').toBe(403);
    const invoiced = await detail('finance', 'work_orders', (await rowIn('finance', 'work_orders', 'invoiced')).id);
    expect(offered(invoiced)).not.toContain('invoice');

    // amount lock: the hours (what the invoice is built on) are read-only once the job is done, the title stays editable
    expect(levelOf(done.access, await col('work_orders', 'title')), 'title once done').toBe('edit');
    expect(await writeRefusal('finance', 'work_orders', done, 'labour_hours')).toEqual({ status: 403, code: 'state_locked' });

    // the amount lock on the invoice itself: the amount is editable on a draft and read-only once approved; "paid" stays editable. The invoice is
    // created for this test (finance may create) and archived after it.
    const invoicesId = await tid('invoices');
    const invoiced0 = await rowIn('finance', 'work_orders', 'invoiced');
    const finance = await as('finance');
    const created = await finance.post<RowDTO>(`/v1/tables/${invoicesId}/rows`, { values: { label: `E2E invoice ${Date.now()}`, work_order: invoiced0.id, amount: 1000 } });
    try {
      const draft = await detail('finance', 'invoices', created.id);
      expect(levelOf(draft.access, await col('invoices', 'amount')), 'amount on a draft').toBe('edit');
      expect(offered(draft), 'finance is offered Approve on a draft').toContain('approve');
      await finance.post(`/v1/runs/${runIdOf(draft)}/transitions/approve`, { input: {} });
      const approved = await detail('finance', 'invoices', created.id);
      expect(levelOf(approved.access, await col('invoices', 'paid')), 'paid once approved').toBe('edit');
      expect(await writeRefusal('finance', 'invoices', approved, 'amount')).toEqual({ status: 403, code: 'state_locked' });
      await finance.patch(`/v1/tables/${invoicesId}/rows/${created.id}`, { values: { paid: true }, expectedVersion: approved.row.version });
    } finally {
      await (await as('owner')).post(`/v1/tables/${invoicesId}/rows/${created.id}/archive`, {}).catch((e) => console.warn(`archive invoice ${created.id}: ${e}`));
    }

    // every invoice (central, unscoped)
    expect(await totalOf('finance', 'invoices')).toBe(await totalOf('owner', 'invoices'));
  });

  test('region roles (and nothing else) get 404 on work orders, assets and invoices; their sidebar offers Sites only', async ({ page: pw }) => {
    for (const u of ['region_viewer', 'region_editor'] as SampleRole[]) {
      for (const t of ['work_orders', 'assets', 'invoices', 'inspections']) expect(await refusal(async () => rows(u, t)), `${u} ${t}`).toBe(404);
    }
    const modules = await (await as('region_viewer')).get<ModuleDTO[]>(`/v1/workspaces/${WS}/modules`);
    const tableKeys = modules.flatMap((m) => m.tables.map((t) => t.key));
    expect(tableKeys).toContain('sites');
    for (const k of ['work_orders', 'assets', 'invoices']) expect(tableKeys, k).not.toContain(k);

    await signInSample(pw, 'region_viewer', 'ops');
    await pw.goto(await gridUrl('sites'));
    const nav = pw.getByRole('navigation', { name: 'Workspace' });
    await expect(header(pw, await columnLabel('sites', 'name')).first()).toBeVisible(); // control: the page rendered
    for (const name of ['Work orders', 'Assets', 'Invoices']) await expect(nav.getByRole('link', { name, exact: true }), name).toHaveCount(0);
  });

  test('admin (approver): every column, every region, every action; the customer phone is in the rows', async () => {
    const regions = new Set((await rows('approver', 'sites')).map((r) => String(r.values.region)));
    expect(regions.size, 'the approver sees every region').toBeGreaterThanOrEqual(2);
    for (const t of ['sites', 'work_orders', 'invoices']) {
      const access = await myAccess('approver', t);
      const lv = await levels(access, t);
      expect(Object.values(lv).every((l) => l !== 'hidden'), `${t}: no hidden column`).toBe(true);
      for (const a of ['view', 'create', 'edit', 'comment', 'export'] as const) expect(access.actions, `${t} ${a}`).toContain(a);
    }
    for (const k of FINANCE_HIDDEN) expect(Object.keys((await rows('approver', 'work_orders'))[0]!.values), k).toContain(k);
  });

  test('sites view "Sites by region": grouped by region, scoped per person', async ({ page: pw }) => {
    const regionsOf = (rs: RowDTO[]) => [...new Set(rs.map((r) => String(r.values.region)))].sort();
    expect(regionsOf(await rows('owner', 'sites')).length, 'the owner sees several regions').toBeGreaterThan(1);
    expect(regionsOf(await rows('technician', 'sites'))).toEqual(['north']);
    expect(regionsOf(await rows('region_viewer', 'sites'))).toEqual(['south']);

    // the saved view in the UI: for the technician it shows the North group only (the owner's sites do hold other regions, so the absence is real)
    await signInSample(pw, 'technician', 'ops');
    await pw.goto(await gridUrl('sites'));
    await selectView(pw, 'Sites by region');
    const group = pw.getByRole('rowheader', { name: /^North\b/ });
    await expect(group).toBeVisible();
    await expect(group).toHaveAttribute('aria-expanded', 'true');
    await expect(pw.locator('[role=row][data-row-id]').first()).toBeVisible();
    for (const other of ['South', 'East', 'West']) await expect(pw.getByRole('rowheader', { name: new RegExp(`^${other}\\b`) }), other).toHaveCount(0);
  });

  test('view as finance in the builder shows the same columns and read-only set as the finance person sees in ops', async ({ page: pw }) => {
    const owner = await as('owner');
    for (const t of ['work_orders', 'sites', 'invoices']) {
      const own = await levels(await myAccess('finance', t), t);
      const viewed = await owner.post<ExplainResult>(`/v1/tables/${await tid(t)}/explain`, { as: { roleKey: 'finance' } });
      // the role preview matches the person (who holds finance, plus the base member role: the preview models both)
      const preview = await levels({ columns: viewed.access.columns } as MyAccessDTO, t);
      expect(shown(preview), `${t} visible columns`).toEqual(shown(own));
      expect(editable(preview), `${t} editable columns`).toEqual(editable(own));
    }

    // the builder preview: hidden columns are absent
    await signInSample(pw, 'owner', 'builder');
    const woId = await tid('work_orders');
    await pw.goto(`${appUrl('builder')}/w/${WS}/tables/${woId}?tab=access&as=${encodeURIComponent('role:finance')}`);
    await expect(pw.getByTestId('view-as-banner')).toBeVisible();
    const preview = pw.getByTestId('preview-rows');
    await expect(preview.getByRole('columnheader', { name: await columnLabel('work_orders', 'title'), exact: true })).toBeVisible();
    for (const k of FINANCE_HIDDEN) await expect(preview.getByRole('columnheader', { name: await columnLabel('work_orders', k), exact: true })).toHaveCount(0);
  });

  test('view as the technician in the builder shows the same rows as they see in ops', async ({ page: pw }) => {
    test.setTimeout(180_000);
    const members = await (await as('owner')).get<{ userId: string; email: string }[]>(`/v1/workspaces/${WS}/members`);
    const technicianId = members.find((m) => m.email === sampleEmail('technician'))!.userId;
    for (const t of ['sites', 'work_orders']) {
      const own = await page('technician', t, [], undefined, 100);
      const viewed = await page('owner', t, [], `user:${technicianId}`, 100);
      expect(viewed.total, t).toBeGreaterThan(0);
      expect(viewed.total, `${t} total`).toBe(own.total);
      expect(viewed.rows.map((r) => r.id).sort(), t).toEqual(own.rows.map((r) => r.id).sort());
    }

    // the builder renders the same rows for the subject: every site in the preview is in the technician's region
    await signInSample(pw, 'owner', 'builder');
    const sitesId = await tid('sites');
    await pw.goto(`${appUrl('builder')}/w/${WS}/tables/${sitesId}?tab=access&as=${encodeURIComponent(`user:${technicianId}`)}`);
    await expect(pw.getByTestId('view-as-banner')).toBeVisible();
    await expect(pw.getByTestId('preview-rows').locator('[role=row][data-row-id]').first()).toBeVisible();
    for (const cell of await pw.getByTestId('preview-rows').locator('[role=row][data-row-id] [data-column="region"]').allInnerTexts()) expect(cell.trim()).toMatch(/^north$/i);
  });
});
