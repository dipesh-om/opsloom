import { expect, test } from '@playwright/test';
import { sampleUser, SAMPLE_OPS_TENANT } from '../../support/sample-ops';

type Row = { id: string; values: Record<string, unknown> };
type Page = { rows: Row[]; nextCursor: string | null; total: number };
type Mod = { tables?: { id: string; key: string }[] };

async function tableId(api: Awaited<ReturnType<typeof sampleUser>>, key: string): Promise<string> {
  const mods = await api.get<Mod[] | { items: Mod[] }>(`/v1/workspaces/${SAMPLE_OPS_TENANT.id}/modules`);
  for (const m of Array.isArray(mods) ? mods : mods.items) for (const t of m.tables ?? []) if (t.key === key) return t.id;
  throw new Error(`table ${key} not found`);
}

async function allRows(api: Awaited<ReturnType<typeof sampleUser>>, tid: string): Promise<Row[]> {
  const out: Row[] = [];
  let after: string | null = null;
  do {
    const page: Page = await api.get<Page>(`/v1/tables/${tid}/rows`, { limit: 100, ...(after ? { after } : {}) });
    out.push(...page.rows);
    after = page.nextCursor;
  } while (after);
  return out;
}

/** These two specs read every work order and assert the T1 volume. On a T2 stack (30,000 work orders) they are skipped, not failed. */
const T1_WORK_ORDERS = 80;
async function skipUnlessT1Volume(api: Awaited<ReturnType<typeof sampleUser>>, tid: string): Promise<void> {
  const page = await api.get<Page>(`/v1/tables/${tid}/rows`, { limit: 1 });
  test.skip(page.total !== T1_WORK_ORDERS, `assumes the T1 volume (${T1_WORK_ORDERS} work orders); this stack holds ${page.total}`);
}

test.describe('[platform] Sample Ops T1 @core', () => {
  // the people (<role>@sample-ops.example.test) exist only in the Sample Ops world: the core workspace has none (a T2 run for the sample-ops world keeps them), so sign-in is 401

  test('dispatcher sees 80 work orders across states', async () => {
    const api = await sampleUser('dispatcher');
    const woId = await tableId(api, 'work_orders');
    await skipUnlessT1Volume(api, woId);
    const rows = await allRows(api, woId);
    expect(rows).toHaveLength(T1_WORK_ORDERS);
    const states = new Set(rows.map((r) => String(r.values.status)));
    for (const s of ['open', 'assigned', 'in_progress', 'done', 'invoiced']) expect(states.has(s), `state ${s}`).toBe(true);
  });

  test('technician sees own region only and customer phone masked', async () => {
    const tech = await sampleUser('technician');
    const sites = await allRows(tech, await tableId(tech, 'sites'));
    expect(sites.length).toBeGreaterThan(0);
    expect(new Set(sites.map((s) => s.values.region))).toEqual(new Set(['north']));

    const owner = await sampleUser('owner');
    const wo = await tableId(owner, 'work_orders');
    const ownerRows = await allRows(owner, wo);
    const techRows = await allRows(tech, wo);
    const withPhone = (rs: Row[]) => rs.find((r) => typeof r.values.customer_phone === 'string' && r.values.customer_phone);
    const full = withPhone(ownerRows)!;
    expect(full.values.customer_phone).toMatch(/\d{10}/);
    const seen = techRows.find((r) => r.id === full.id) ?? withPhone(techRows)!;
    expect(String(seen.values.customer_phone)).toMatch(/^•+\d{4}$/);
  });

  test('finance invoice needs a second approver', async () => {
    const owner = await sampleUser('owner');
    const wo = await tableId(owner, 'work_orders');
    await skipUnlessT1Volume(owner, wo);
    const done = (await allRows(owner, wo)).find((r) => r.values.status === 'done')!;
    const detail = await owner.get<{ statuses: { run: { id: string } | null }[] }>(`/v1/tables/${wo}/rows/${done.id}`);
    const runId = detail.statuses.find((s) => s.run)!.run!.id;

    // The technician who did the job may not invoice it.
    const tech = await sampleUser('technician');
    const refused = await tech.post(`/v1/runs/${runId}/transitions/invoice`, { input: {} }).then(() => null, (e: { status?: number }) => e.status ?? 0);
    expect(refused, 'a technician is refused with a 4xx').toBeGreaterThanOrEqual(400);
    expect(refused).toBeLessThan(500);
    // A finance person can; the row is then invoiced.
    const fin = await sampleUser('finance');
    await fin.post(`/v1/runs/${runId}/transitions/invoice`, { input: {} });
    await expect.poll(async () => (await owner.get<{ row: Row }>(`/v1/tables/${wo}/rows/${done.id}`)).row.values.status, { timeout: 20_000 }).toBe('invoiced');
  });
});
