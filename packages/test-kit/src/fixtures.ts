import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect as pwExpect, test as base, type Locator, type Page } from '@playwright/test';
import { kitApi, linkTo, tableIdOf } from './builders.ts';
import { KitAssertionError, type KitErrorCode } from './redact.ts';
import { readRun } from './registry.ts';
import { sel } from './selectors.ts';
import { workerKit } from './worker.ts';
import type { KitClient } from './client.ts';

export { expect } from '@playwright/test';

export type FieldInput = string | number | boolean | null | string[] | { file: string } | { link: string };
export type DeniedAction =
  | { transition: string; check?: string; fourEyes?: true }
  | { create: string }
  | { edit: string }
  | { delete: true }
  | { export: string }
  | { unmask: string };

export interface TableView {
  key: string;
  id: string;
  visibleRowKeys(): Promise<string[]>;
}
export interface RecordView {
  table: string;
  rowKey: string;
  rowId: string;
}

export interface KitFixtures {
  /** Opens a fresh browser context signed in as the test user holding `role`; later helpers act on that page. */
  asRole(role: string): Promise<Page>;
  workspace(key: string): Promise<{ key: string; slug: string }>;
  openTable(table: string): Promise<TableView>;
  openRecord(table: string, rowKey: string): Promise<RecordView>;
  fillForm(fields: Record<string, FieldInput>): Promise<void>;
  fireTransition(key: string, opts?: { form?: Record<string, FieldInput>; confirmWarnings?: boolean }): Promise<void>;
  expectState(state: string): Promise<void>;
  expectField(column: string, expected: unknown): Promise<void>;
  expectMasked(column: string): Promise<void>;
  expectDenied(action: DeniedAction): Promise<void>;
  screenshotIf(failed: boolean): Promise<string | null>;
}

/** The fixture names this module adds; the API snapshot freezes them. The check below fails to compile if one is missing. */
export const KIT_FIXTURE_NAMES = [
  'asRole', 'workspace', 'openTable', 'openRecord', 'fillForm', 'fireTransition', 'expectState', 'expectField', 'expectMasked', 'expectDenied', 'screenshotIf',
] as const satisfies readonly (keyof KitFixtures)[];
type MissingFixtureName = Exclude<keyof KitFixtures, (typeof KIT_FIXTURE_NAMES)[number]>;
const allFixturesNamed: [MissingFixtureName] extends [never] ? true : never = true;
void allFixturesNamed;

const TIMEOUT = 15_000;
const MASK_RE = /[*•●#]|^x{2,}/i;

/** Runs `step`; any failure becomes a coded error naming keys only. The raw error stays in `cause`, never in the message. */
async function coded<T>(code: KitErrorCode, keys: Record<string, string | number>, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (e) {
    if (e instanceof KitAssertionError) throw e;
    throw new KitAssertionError(code, keys, e);
  }
}

const seg = encodeURIComponent;

export const test = base.extend<KitFixtures>({
  asRole: async ({ browser, page }, use) => {
    const opened: Page[] = [];
    const state = currentOf(page);
    await use(async (role) => {
      const kit = workerKit();
      kit.as(role); // unknown_role before any browser work
      const context = await browser.newContext({ storageState: kit.storageStateOf(role) });
      const p = await context.newPage();
      opened.push(p);
      state.page = p;
      state.role = role;
      state.record = null;
      return p;
    });
    for (const p of opened) await p.context().close();
  },

  workspace: async ({}, use) => {
    await use(async (key) => {
      const kit = workerKit();
      const ws = kit.run.workspaces.find((w) => w.key === key || w.slug === key);
      // The registry is the allow-list: only workspaces this run created are ever addressed.
      if (!ws) throw new KitAssertionError('unknown_workspace', { workspace: key });
      return { key: ws.key, slug: ws.slug };
    });
  },

  openTable: async ({ page }, use) => {
    const st = currentOf(page);
    await use(async (table) => {
      const kit = workerKit();
      const id = await tableIdOf(table);
      await coded('state_mismatch', { table }, async () => {
        await st.page.goto(`/${seg(kit.workspaceSlug)}/t/${seg(table)}`);
        await st.page.getByRole('grid').first().waitFor({ timeout: TIMEOUT });
      });
      return {
        key: table,
        id,
        visibleRowKeys: async () => {
          const ids = await st.page.locator(sel.gridRow).evaluateAll((els) => els.map((e) => e.getAttribute('data-row-id') ?? ''));
          const byId = new Map(Object.entries(readRun(kit.settings.outDir).rows).filter(([k]) => k.startsWith(`${table}/`)).map(([k, v]) => [v, k.slice(table.length + 1)]));
          return ids.map((i) => byId.get(i)).filter((k): k is string => !!k);
        },
      };
    });
  },

  openRecord: async ({ page }, use) => {
    const st = currentOf(page);
    await use(async (table, rowKey) => {
      const kit = workerKit();
      const rowId = await linkTo(table, rowKey);
      await coded('state_mismatch', { table }, async () => { // the row key can be a field value, so it is not a key here
        await st.page.goto(`/${seg(kit.workspaceSlug)}/t/${seg(table)}/r/${seg(rowId)}`);
        await st.page.locator(sel.recordHeader).waitFor({ timeout: TIMEOUT });
      });
      st.record = { table, rowKey, rowId };
      return st.record;
    });
  },

  fillForm: async ({ page }, use) => {
    const st = currentOf(page);
    await use((fields) => fill(st.page, fields));
  },

  fireTransition: async ({ page }, use) => {
    const st = currentOf(page);
    await use(async (key, opts = {}) => {
      const rec = needRecord(st);
      const client = await actorClient(st);
      const t = await availableTransition(client, rec, key);
      if (!t) throw new KitAssertionError('transition_refused', { transition: key, role: st.role ?? 'default' });
      const p = st.page;
      await coded('transition_refused', { transition: key }, async () => {
        const direct = p.locator(sel.recordActions).getByRole('button', { name: t.name, exact: true });
        if (!(await direct.count())) await p.locator(sel.recordActions).getByRole('button', { name: sel.moreActions }).click();
        await (await direct.count() ? direct : p.getByRole('menuitem', { name: t.name, exact: true })).first().click();
        const dialog = p.getByRole('dialog', { name: t.name, exact: true });
        await dialog.waitFor({ timeout: TIMEOUT });
        if (opts.form) await fill(p, opts.form, dialog);
        const next = dialog.getByRole('button', { name: sel.actionContinue, exact: true });
        if (await next.count()) await next.click();
        const warn = dialog.getByRole('checkbox', { name: sel.reviewedWarnings });
        if (opts.confirmWarnings && (await warn.count())) await warn.check();
        await dialog.getByRole('button', { name: sel.actionConfirm, exact: true }).click();
        await dialog.waitFor({ state: 'hidden', timeout: TIMEOUT });
      });
    });
  },

  expectState: async ({ page }, use) => {
    const st = currentOf(page);
    await use(async (state) => {
      const rec = needRecord(st);
      const client = await actorClient(st);
      await coded('state_mismatch', { state }, async () => {
        await pwExpect
          .poll(async () => (await detail(client, rec)).statuses.map((s) => s.state), { timeout: TIMEOUT })
          .toContain(state);
        const name = await stateName(client, rec, state);
        await pwExpect(st.page.locator(sel.statusPills)).toContainText(name, { timeout: TIMEOUT });
      });
    });
  },

  expectField: async ({ page }, use) => {
    const st = currentOf(page);
    await use(async (column, expected) => {
      await coded('field_mismatch', { column }, async () => {
        const cell = st.page.locator(sel.detailCell(column)).first();
        await pwExpect
          .poll(async () => JSON.parse((await cell.getAttribute('data-value')) ?? 'null') as unknown, { timeout: TIMEOUT })
          .toEqual(expected);
      });
    });
  },

  expectMasked: async ({ page }, use) => {
    const st = currentOf(page);
    await use(async (column) => {
      const rec = needRecord(st);
      const client = await actorClient(st);
      await coded('not_masked', { column }, async () => {
        await st.page.locator(sel.maskedCell(column)).first().waitFor({ timeout: TIMEOUT });
        const col = (await detail(client, rec)).columns.find((c) => c.key === column);
        if (!col?.masked) throw new KitAssertionError('not_masked', { column, where: 'api' });
        const shown = JSON.parse((await st.page.locator(sel.maskedCell(column)).first().getAttribute('data-value')) ?? 'null') as unknown;
        if (shown !== null && !(typeof shown === 'string' && MASK_RE.test(shown))) throw new KitAssertionError('not_masked', { column, where: 'value' });
      });
    });
  },

  expectDenied: async ({ page }, use) => {
    const st = currentOf(page);
    await use(async (action) => {
      const name = Object.keys(action)[0] ?? 'action';
      const ui = await offeredInUi(st, action);
      const server = await allowedByServer(st, action);
      if (ui) throw new KitAssertionError('not_denied', { action: name, where: 'ui' });
      if (server) throw new KitAssertionError('denied_ui_only', { action: name });
    });
  },

  screenshotIf: async ({ page }, use, info) => {
    const st = currentOf(page);
    await use(async (failed) => {
      if (!failed) return null;
      const dir = join(workerKit().settings.outDir, 'screens');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${info.title.replace(/[^\w.-]+/g, '_').slice(0, 80)}.png`);
      await st.page.screenshot({ path });
      return path; // stays on disk under outDir; never attached to a report
    });
  },
});

// -- per-test state: the page helpers act on, the role it is signed in as, the open record ---------------------

interface Current {
  page: Page;
  role: string | null;
  record: RecordView | null;
}
const states = new WeakMap<Page, Current>();
function currentOf(page: Page): Current {
  let s = states.get(page);
  if (!s) states.set(page, (s = { page, role: null, record: null }));
  return s;
}
function needRecord(st: Current): RecordView {
  if (!st.record) throw new KitAssertionError('unknown_row', { row: 'none_open' });
  return st.record;
}
/** The actor's own session, so access is judged as that user; the built-in page (no role) uses the run's test key. */
async function actorClient(st: Current): Promise<KitClient> {
  return st.role ? workerKit().as(st.role) : kitApi();
}

// -- API reads ---------------------------------------------------------------------------------------------------

interface Detail {
  columns: { key: string; masked?: boolean }[];
  statuses: { workflowId: string; state: string | null; available: { key: string; name: string }[] }[];
  access: { actions: string[]; columns: Record<string, string> };
}
async function detail(c: KitClient, rec: RecordView): Promise<Detail> {
  return c.get<Detail>(`/v1/tables/${seg(await tableIdOf(rec.table))}/rows/${seg(rec.rowId)}`);
}
async function availableTransition(c: KitClient, rec: RecordView, key: string): Promise<{ key: string; name: string } | undefined> {
  return (await detail(c, rec)).statuses.flatMap((s) => s.available).find((t) => t.key === key);
}
async function stateName(c: KitClient, rec: RecordView, state: string): Promise<string> {
  try {
    const d = await detail(c, rec);
    const wf = d.statuses.find((s) => s.state === state)?.workflowId;
    if (!wf) return state;
    const w = await c.get<{ versions?: { id: string; status: string }[] }>(`/v1/workflows/${seg(wf)}`);
    const v = w.versions?.find((x) => x.status === 'published') ?? w.versions?.[0];
    if (!v) return state;
    const g = await c.get<{ states?: { key: string; name: string }[] }>(`/v1/workflow-versions/${seg(v.id)}`);
    return g.states?.find((s) => s.key === state)?.name ?? state;
  } catch {
    return state; // the label is a convenience; the API state check above is the assertion
  }
}

// -- expectDenied: both sides --------------------------------------------------------------------------------------

async function offeredInUi(st: Current, a: DeniedAction): Promise<boolean> {
  const p = st.page;
  const shown = async (l: Locator): Promise<boolean> => (await l.count()) > 0 && (await l.first().isVisible());
  if ('transition' in a) {
    const rec = needRecord(st);
    const name = await transitionName(st, rec, a.transition);
    if (!name) return false; // not even in the actor's available list
    const inBar = p.locator(sel.recordActions).getByRole('button', { name, exact: true });
    if (await shown(inBar)) return true;
    const more = p.locator(sel.recordActions).getByRole('button', { name: sel.moreActions });
    if (!(await shown(more))) return false;
    await more.click();
    const item = await shown(p.getByRole('menuitem', { name, exact: true }));
    await p.keyboard.press('Escape');
    return item;
  }
  if ('create' in a) return shown(p.getByRole('button', { name: sel.newRow, exact: true }));
  if ('delete' in a) return shown(p.getByRole('button', { name: sel.deleteControl }));
  if ('export' in a) return shown(p.getByRole('button', { name: sel.exportControl }));
  if ('unmask' in a) return shown(p.locator(sel.detailCell(a.unmask)).getByRole('button', { name: sel.unmaskControl }));
  return shown(p.locator(sel.detailCell(a.edit)).locator(sel.editor));
}

/** True when the server would accept it. Nothing is changed: transitions use a dry run, the rest read the actor's access. */
async function allowedByServer(st: Current, a: DeniedAction): Promise<boolean> {
  const c = await actorClient(st);
  if ('transition' in a) {
    const rec = needRecord(st);
    try {
      await c.post(`/v1/runs/${seg(await runIdOf(c, rec))}/transitions/${seg(a.transition)}`, { input: {}, dryRun: true });
      return true;
    } catch (e) {
      if (isRefusal(e, a.fourEyes ? 'four_eyes' : a.check ? 'check' : null)) return false;
      throw e;
    }
  }
  const tableId = await tableIdOf('create' in a ? a.create : 'export' in a ? a.export : (st.record?.table ?? tableFromUrl(st.page)));
  const access = await c.get<{ actions: string[]; columns: Record<string, string> }>(`/v1/tables/${seg(tableId)}/my-access`);
  if ('create' in a) return access.actions.includes('create');
  if ('delete' in a) return access.actions.includes('delete');
  if ('export' in a) return access.actions.includes('export');
  if ('edit' in a) return access.actions.includes('edit') && access.columns[a.edit] === 'edit';
  // The unmask route writes an audit row (and returns the value), so it is never probed. A column the actor cannot read in
  // clear is the denial; whether a masked column may be unmasked (the unmask_data permission) has no read-only source yet.
  return access.columns[a.unmask] === 'read' || access.columns[a.unmask] === 'edit';
}
/** A denial is 403, or 422 for a failed check, or the named code (e.g. four_eyes); a 400/404 is a broken probe and is rethrown. */
function isRefusal(e: unknown, want: 'four_eyes' | 'check' | null): boolean {
  if (!(e instanceof KitAssertionError) || e.code !== 'http_error') return false;
  const status = /status=(\d+)/.exec(e.message)?.[1];
  const code = /code=([\w]+)/.exec(e.message)?.[1] ?? '';
  if (want === 'four_eyes') return code === 'four_eyes';
  if (want === 'check') return status === '422' || status === '403';
  return status === '403';
}

async function runIdOf(c: KitClient, rec: RecordView): Promise<string> {
  const d = await detail(c, rec);
  const run = (d.statuses as unknown as { run?: { id?: string } | null }[]).map((s) => s.run?.id).find((i): i is string => typeof i === 'string');
  if (!run) throw new KitAssertionError('state_mismatch', { reason: 'no_active_run' });
  return run;
}
async function transitionName(st: Current, rec: RecordView, key: string): Promise<string | null> {
  const own = await availableTransition(await actorClient(st), rec, key);
  if (own) return own.name;
  // Not offered to this actor: read the label from the graph with the test key, so the UI is still checked for it.
  const c = await kitApi();
  const wf = (await detail(c, rec)).statuses[0]?.workflowId;
  if (!wf) return null;
  const w = await c.get<{ versions?: { id: string; status: string }[] }>(`/v1/workflows/${seg(wf)}`);
  const v = w.versions?.find((x) => x.status === 'published') ?? w.versions?.[0];
  if (!v) return null;
  const g = await c.get<{ transitions?: { key: string; name: string }[] }>(`/v1/workflow-versions/${seg(v.id)}`);
  return g.transitions?.find((t) => t.key === key)?.name ?? null;
}
function tableFromUrl(p: Page): string {
  const m = /\/t\/([^/?#]+)/.exec(new URL(p.url()).pathname);
  if (!m?.[1]) throw new KitAssertionError('unknown_row', { row: 'no_table_open' });
  return decodeURIComponent(m[1]);
}

// -- form filling --------------------------------------------------------------------------------------------------

async function fill(p: Page, fields: Record<string, FieldInput>, scope?: Locator): Promise<void> {
  const root = scope ?? p.locator('body');
  for (const [key, v] of Object.entries(fields)) {
    await coded('field_mismatch', { column: key }, async () => {
      const field = root.locator(sel.field(key)).first();
      await field.waitFor({ timeout: TIMEOUT });
      if (v === null) return void (await field.locator('input, textarea').first().fill(''));
      if (typeof v === 'boolean') return void (await field.getByRole('checkbox').setChecked(v));
      if (typeof v === 'number') return void (await field.locator('input').first().fill(String(v)));
      if (Array.isArray(v)) {
        for (const o of v) {
          await field.getByRole('combobox').first().click();
          await p.getByRole('option', { name: o, exact: true }).click();
        }
        return;
      }
      if (typeof v === 'object' && 'file' in v) return void (await field.locator('input[type=file]').setInputFiles(v.file));
      if (typeof v === 'object' && 'link' in v) {
        const cut = v.link.indexOf('/');
        const [table, rowKey] = [v.link.slice(0, cut), v.link.slice(cut + 1)];
        await linkTo(table, rowKey); // fails with unknown_row before the UI is touched
        await field.getByRole('combobox').first().click();
        await p.getByRole('option', { name: rowKey }).first().click();
        return;
      }
      const combo = field.getByRole('combobox');
      if (await combo.count()) {
        await combo.first().click();
        return void (await p.getByRole('option', { name: v, exact: true }).click());
      }
      await field.locator('input, textarea').first().fill(v);
    });
  }
}
