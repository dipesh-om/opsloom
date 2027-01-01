import { statSync } from 'node:fs';
import path from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import type { AddColumnRequest, ColumnDTO, ColumnType, ModuleDTO, TableDTO } from '@wb/types';
import { apiAs, WORKSPACE } from './api.ts';
import { newFixtureModuleKey, trackFixture } from './cleanup.ts';
import { createForm, createWorkflow, publish } from './factory.ts';
import { requires } from './requires.ts';
import { memberLabel, userIdFor } from './tenant.ts';

/** The seeded user ids of this run's world (core people, or db/seed.dev.sql in the demo world); member cells store them. */
export const USER_ID: Record<'alice' | 'carol' | 'dave', string> = {
  alice: userIdFor('alice'),
  carol: userIdFor('carol'),
  dave: userIdFor('dave'),
};

export interface EveryTypeTable {
  moduleId: string;
  moduleKey: string;
  itemsId: string;
  vendorsId: string;
  /** items' columns by key. */
  columns: Record<string, ColumnDTO>;
  /** items' seed row ids by `name`. */
  rows: Record<string, string>;
  vendorRows: Record<'V1' | 'V2' | 'V3', string>;
  /** `approval`, bound to the `status` column (withWorkflow only). */
  workflowId?: string;
  /** `compliance`, bound to the `compliance` column (withWorkflow only). */
  complianceWorkflowId?: string;
}

const choices = (values: [string, string][]) => ({ choices: values.map(([value, label]) => ({ value, label })) });

/**
 * Builds, through the API as alice in the e2e workspace, a module `e2e_<epochSec>_<runId>_<rand>` (so parallel files never collide and cleanup only touches its own) with table
 * `vendors` (title `name`; V1 Acme, V2 Beta, V3 Gamma) and table `items` with one column per enterable type plus
 * 5 seed rows (Track B's canonical values; `cherry` stands in for B's empty-name row).
 *
 * `withWorkflow` also binds, through the workflow endpoints and with a manual start (every row reads "Not started" until a run
 * is started), workflow `approval` (Draft → Review → Approved) to column `status` and workflow `compliance` (Draft → Done) to
 * column `compliance`. `submit` (Draft → Review) takes a `note` and `approve` (Review → Approved) carries the block check
 * "Amount over limit" (amount above 1000) and the warning "Weekend approval" (the due date is a Sunday: grape's 2026-09-27;
 * the rule language has no weekday operator, so the date is spelled out). verification_manager (erin) fires both, admins always can.
 */
export async function makeEveryTypeTable(opts: { withWorkflow?: boolean } = {}): Promise<EveryTypeTable> {
  if (opts.withWorkflow) await requires('engine');
  const api = await apiAs('alice');
  const ws = WORKSPACE.slug;
  const moduleKey = newFixtureModuleKey();
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${ws}/modules`, { key: moduleKey, name: moduleKey });

  // table keys are unique per workspace, so they carry the module's suffix; the names stay `vendors` / `items`
  const addTable = async (name: string, columns: AddColumnRequest[]): Promise<TableDTO> => {
    const created = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `${name}_${moduleKey.slice(4)}`, name });
    for (const c of columns) await api.post(`/v1/tables/${created.id}/columns`, c);
    const table = await api.get<TableDTO>(`/v1/tables/${created.id}`);
    const title = table.columns.find((c) => c.key === 'name')!;
    await api.patch(`/v1/tables/${created.id}`, { titleColumnId: title.id });
    return api.get<TableDTO>(`/v1/tables/${created.id}`);
  };

  const vendors = await addTable('vendors', [{ key: 'name', label: 'Name', type: 'text' }]);
  const vendorRows = {} as Record<'V1' | 'V2' | 'V3', string>;
  for (const [k, name] of [['V1', 'V1 Acme'], ['V2', 'V2 Beta'], ['V3', 'V3 Gamma']] as const) {
    vendorRows[k] = (await api.post<{ id: string }>(`/v1/tables/${vendors.id}/rows`, { values: { name } })).id;
  }

  const items = await addTable('items', [
    { key: 'name', label: 'Name', type: 'text' },
    { key: 'notes', label: 'Notes', type: 'long_text' },
    { key: 'email', label: 'Email', type: 'email' },
    { key: 'site', label: 'Site', type: 'url' },
    { key: 'phone', label: 'Phone', type: 'phone' },
    { key: 'amount', label: 'Amount', type: 'number' },
    { key: 'price', label: 'Price', type: 'currency' },
    { key: 'due', label: 'Due', type: 'date' },
    { key: 'at', label: 'At', type: 'datetime' },
    { key: 'done', label: 'Done', type: 'checkbox' },
    { key: 'stage', label: 'Stage', type: 'single_select', options: choices([['a', 'Alpha'], ['b', 'Beta'], ['c', 'Gamma']]) },
    { key: 'tags', label: 'Tags', type: 'multi_select', options: choices([['x', 'x'], ['y', 'y'], ['z', 'z']]) },
    { key: 'owner', label: 'Owner', type: 'member' },
    { key: 'vendor', label: 'Vendor', type: 'link', linkTableId: vendors.id },
    { key: 'doc', label: 'Doc', type: 'file' },
  ]);

  const seed: Record<string, Record<string, unknown>> = {
    apple: {
      notes: 'red fruit', email: 'apple@example.com', site: 'https://apple.example.io', phone: '+1-555-0100', amount: 10, price: 9.99,
      due: '2026-09-21', at: '2026-09-26T20:00:00Z', done: true, stage: 'a', tags: ['x', 'y'], owner: USER_ID.carol, vendor: vendorRows.V1,
    },
    grape: {
      email: 'grape@example.com', site: 'https://grape.example.com', phone: '+1-555-0200', amount: 20, price: 10,
      due: '2026-09-27', at: '2026-09-27T10:00:00Z', done: false, stage: 'b', tags: ['y'], owner: USER_ID.dave, vendor: vendorRows.V2,
    },
    banana: { notes: 'yellow' },
    'Apple pie': {
      notes: 'dessert', phone: '+1-555-0300', amount: 30, price: 10.01, due: '2026-09-01', at: '2026-08-31T23:00:00Z', done: true, stage: 'a',
      tags: ['x', 'z'], owner: USER_ID.carol, vendor: vendorRows.V1,
    },
    cherry: {
      amount: 20, price: 10, due: '2026-10-05', at: '2026-10-05T00:00:00Z', done: false, stage: 'c', owner: USER_ID.dave, vendor: vendorRows.V3,
    },
  };
  const rows: Record<string, string> = {};
  for (const [name, values] of Object.entries(seed)) {
    try {
      rows[name] = (await api.post<{ id: string }>(`/v1/tables/${items.id}/rows`, { values: { name, ...values } })).id;
    } catch (err) {
      throw new Error(`fixture row ${name}: ${(err as Error).message} ${JSON.stringify((err as { details?: unknown }).details)}`);
    }
  }

  trackFixture(mod.id, moduleKey, [items.id, vendors.id]);
  const fx: EveryTypeTable = {
    moduleId: mod.id,
    moduleKey,
    itemsId: items.id,
    vendorsId: vendors.id,
    columns: Object.fromEntries(items.columns.map((c) => [c.key, c])),
    rows,
    vendorRows,
  };
  if (opts.withWorkflow) await bindWorkflows(api, fx, ws);
  return fx;
}

type Api = Awaited<ReturnType<typeof apiAs>>;

/** The roles that start and submit on the fixture's workflows: erin's, on top of the admins every transition always lets in (approve is admins only, so her task leaves her list once she submits). */
const ACTOR_ROLES = ['verification_manager'];

async function bindWorkflows(api: Api, fx: EveryTypeTable, ws: string): Promise<void> {
  const noteForm = await createForm(api, { ws, tableId: fx.itemsId, fields: [{ key: 'note', type: 'text', label: 'Note', unbound: true }], name: 'approval note' });
  const approval = await createWorkflow(api, {
    tableId: fx.itemsId,
    name: 'approval',
    statusColumn: { key: 'status', label: 'Approval' },
    startPolicy: 'manual',
    states: ['draft', 'review', 'approved'],
    transitions: [
      { key: 'submit', from: 'draft', to: 'review', roles: ACTOR_ROLES, formId: noteForm.id },
      {
        key: 'approve', from: 'review', to: 'approved', roles: [],
        checks: [
          { key: 'amount_ok', label: 'Amount over limit', rule: { '<=': [{ var: 'row.amount' }, 1000] }, message: 'Amount over limit', severity: 'block' },
          { key: 'weekend', label: 'Weekend approval', rule: { '!=': [{ var: 'row.due' }, '2026-09-27'] }, message: 'Weekend approval', severity: 'warn' },
        ],
      },
    ],
  });
  const compliance = await createWorkflow(api, {
    tableId: fx.itemsId,
    name: 'compliance',
    statusColumn: { key: 'compliance', label: 'Compliance' },
    startPolicy: 'manual',
    states: ['draft', 'done'],
    transitions: [{ key: 'comply', from: 'draft', to: 'done', roles: ACTOR_ROLES }],
  });
  // firing a transition needs edit on the row, and My tasks only lists runs the actor can act on
  for (const role of ACTOR_ROLES) await api.put(`/v1/modules/${fx.moduleId}/access/${role}`, { actions: ['view', 'edit'], scopes: {} });
  for (const wf of [approval, compliance]) {
    await publish(api, wf);
    for (const role of ACTOR_ROLES) {
      await api.put(`/v1/workflows/${wf.id}/access/${role}`, { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false });
    }
  }
  fx.workflowId = approval.id;
  fx.complianceWorkflowId = compliance.id;
  // the status columns exist once the bindings do: re-read the table so fx.columns carries them
  const table = await api.get<TableDTO>(`/v1/tables/${fx.itemsId}`);
  fx.columns = Object.fromEntries(table.columns.map((c) => [c.key, c]));
}

export interface EnterableType {
  key: string;
  type: ColumnType;
  /** Types the value into `cell` the way a user would and commits it. */
  enter(page: Page, cell: Locator, fx: EveryTypeTable, gesture?: Gesture): Promise<void>;
  /** The value the API holds afterwards (member: user id; link: `{id, title}`; multi_select: array). */
  raw(fx: EveryTypeTable): unknown;
}

/** How a cell is opened for editing: the grid needs a double click, a form field a single click. */
export type Gesture = 'dblclick' | 'click';
const open = (cell: Locator, gesture: Gesture) => (gesture === 'click' ? cell.click() : cell.dblclick());

const editInput = (page: Page) => page.getByLabel('Edit cell');
const typed = (text: string) => async (page: Page, cell: Locator, _fx?: EveryTypeTable, gesture: Gesture = 'dblclick') => {
  await open(cell, gesture);
  await editInput(page).fill(text);
  await page.keyboard.press('Enter');
};
const pickOption = (name: string) => async (page: Page, cell: Locator, _fx?: EveryTypeTable, gesture: Gesture = 'dblclick') => {
  await open(cell, gesture);
  await page.getByRole('option', { name }).click();
};

/** Where the `doc` upload comes from. */
export const SAMPLE_PDF = path.resolve(__dirname, '../fixtures/sample.pdf');

/** One entry per enterable type, in `items` column order, each entering the value of Task 5's table. */
export const ENTERABLE_TYPES: EnterableType[] = [
  { key: 'name', type: 'text', enter: typed('Widget'), raw: () => 'Widget' },
  { key: 'notes', type: 'long_text', enter: typed('Line 1\nLine 2'), raw: () => 'Line 1\nLine 2' },
  { key: 'email', type: 'email', enter: typed('a@example.com'), raw: () => 'a@example.com' },
  { key: 'site', type: 'url', enter: typed('https://example.com'), raw: () => 'https://example.com' },
  { key: 'phone', type: 'phone', enter: typed('+91 90000 00008'), raw: () => '+919000000008' },
  { key: 'amount', type: 'number', enter: typed('1,234.5'), raw: () => 1234.5 },
  { key: 'price', type: 'currency', enter: typed('99.5'), raw: () => 99.5 },
  { key: 'due', type: 'date', enter: typed('2026-09-27'), raw: () => '2026-09-27' },
  { key: 'at', type: 'datetime', enter: typed('2026-09-27T14:30'), raw: () => '2026-09-27T09:00:00.000Z' }, // 14:30 in Asia/Kolkata
  {
    key: 'done',
    type: 'checkbox',
    enter: async (_page, cell, _fx, gesture = 'dblclick') => {
      await open(cell, gesture); // toggles at once (a form field: one click)
    },
    raw: () => true,
  },
  { key: 'stage', type: 'single_select', enter: pickOption('Beta'), raw: () => 'b' },
  {
    key: 'tags',
    type: 'multi_select',
    enter: async (page, cell, _fx, gesture = 'dblclick') => {
      await open(cell, gesture);
      await page.getByRole('option', { name: 'x', exact: true }).click();
      await page.getByRole('option', { name: 'z', exact: true }).click();
      await page.locator('[data-slot=popover-content]').getByRole('button', { name: 'Done' }).click();
    },
    raw: () => ['x', 'z'],
  },
  { key: 'owner', type: 'member', enter: pickOption(memberLabel('carol')), raw: () => USER_ID.carol },
  { key: 'vendor', type: 'link', enter: pickOption('V2 Beta'), raw: (fx) => ({ id: fx.vendorRows.V2, title: 'V2 Beta' }) },
  {
    key: 'doc',
    type: 'file',
    enter: async (page, cell, _fx, gesture = 'dblclick') => {
      await open(cell, gesture);
      await page.locator('input[type=file]').setInputFiles(SAMPLE_PDF);
      await expect(page.getByText('sample.pdf')).toBeVisible();
      await page.locator('[data-slot=popover-content]').getByRole('button', { name: 'Done' }).click();
    },
    raw: () => [{ name: 'sample.pdf', size: statSync(SAMPLE_PDF).size, mime: 'application/pdf' }],
  },
];

/** Grants the `member` role view on every table of the fixture's module, so restricted-table specs start from "can see". */
export async function grantMemberView(fx: Pick<EveryTypeTable, 'moduleId'>): Promise<void> {
  const api = await apiAs('alice');
  await api.put(`/v1/modules/${fx.moduleId}/access/member`, { actions: ['view'], scopes: {} });
}

/** Adds `count` rows (`bulk-0001`…, amount = 1…count) to the fixture's items table, ten requests at a time. */
export async function seedManyRows(fx: Pick<EveryTypeTable, 'itemsId'>, count: number): Promise<void> {
  const api = await apiAs('alice');
  for (let start = 1; start <= count; start += 10) {
    const batch = Array.from({ length: Math.min(10, count - start + 1) }, (_, i) => start + i);
    await Promise.all(
      batch.map((n) => api.post(`/v1/tables/${fx.itemsId}/rows`, { values: { name: `bulk-${String(n).padStart(4, '0')}`, amount: n } })),
    );
  }
}

/**
 * Sets column levels for a role (default `member`) and lets that role view the module, e.g.
 * `grantColumns(fx, { role: 'member', notes: 'hidden', amount: 'read' })`.
 */
export async function grantColumns(
  fx: Pick<EveryTypeTable, 'moduleId' | 'itemsId' | 'columns'>,
  levels: { role?: string } & Record<string, string | undefined>,
): Promise<void> {
  const { role = 'member', ...byKey } = levels;
  await grantMemberView(fx);
  const api = await apiAs('alice');
  const body = Object.entries(byKey).map(([key, level]) => ({ columnId: fx.columns[key]!.id, roleKey: role, level }));
  await api.put(`/v1/tables/${fx.itemsId}/column-access`, body);
}
