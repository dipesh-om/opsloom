// Helpers for the rules end-to-end suites (spec §12.6, Track T Task 11). They drive the builder's rules test console
// ONLY by the visible text, accessible names and the data-testids listed in docs/reference/features/rules.md ("Stable data-testid
// values"); nothing here reads the console's or the rules module's sources. Rules are built through the console (create
// dialog, JSON tab, Try, Tests, Publish); tables, calculated columns and rows are set up through the platform API.
import { expect, type Locator, type Page } from '@playwright/test';
import type { PlatformClient } from '@wb/core/platform/client';
import type { ModuleDTO, TableDTO } from '@wb/types';
import { appUrl } from './auth.ts';
import { WORKSPACE, uniqueKey } from './api.ts';
import DEFINITIONS from './rule-definitions.json';

export const WS = WORKSPACE.slug; // the tier's workspace slug
export type Api = PlatformClient;
export type RuleKind = 'expression' | 'decision_table' | 'term_list' | 'code';

/** A rule definition as the console's JSON tab and `PUT .../draft` carry it: `{kind?, inputs, params, body, output, tests}`. */
export type Definition = {
  inputs: Record<string, unknown>;
  params: Record<string, unknown>;
  body: unknown;
  output: unknown;
  tests: unknown[];
  [k: string]: unknown;
};

/** A deep copy of one of the sample rule definitions (rule-definitions.json). */
export function definitionOf(key: string): Definition & { kind: RuleKind } {
  const d = (DEFINITIONS as unknown as Record<string, Definition & { kind: RuleKind }>)[key];
  if (!d) throw new Error(`rule-definitions.json has no rule ${key}`);
  return structuredClone(d);
}

// IST calendar dates (the product's business day), so the tests do not flake between 00:00 and 05:30 IST
const istDate = (ms: number): string => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
export const today = (): string => istDate(Date.now());
export const daysAgo = (n: number): string => istDate(Date.now() - n * 86_400_000);

/** Every number that appears in `text`, thousands separators (also the Indian 2,40,000) removed. */
export function numbersIn(text: string): number[] {
  return (text.match(/-?\d[\d,]*(?:\.\d+)?/g) ?? []).map((s) => Number(s.replace(/,/g, '')));
}

export const rulesUrl = (): string => `${appUrl('builder')}/w/${WS}/rules`;

/** The `<select>` or `<input>` under a test id, whichever the console uses. */
export async function setField(locator: Locator, value: string): Promise<void> {
  const tag = await locator.evaluate((el) => el.tagName.toLowerCase());
  if (tag === 'select') await locator.selectOption(value).catch(() => locator.selectOption({ label: value }));
  else await locator.fill(value);
}

/** Opens a side-panel tool (a tab or button of that name) when its root is not already on screen. */
export async function openTool(page: Page, testId: string, name: RegExp | string): Promise<void> {
  const root = page.getByTestId(testId);
  if (await root.isVisible().catch(() => false)) return;
  await page.getByRole('tab', { name }).or(page.getByRole('button', { name })).first().click();
  await expect(root).toBeVisible();
}

export type Made = { ruleIds: string[]; mod?: ModuleDTO; tables: TableDTO[] };
export const newMade = (): Made => ({ ruleIds: [], tables: [] });

/** The rule id of a key (the API list, as alice), polled: the create dialog finishes before the list shows it. */
export async function ruleIdByKey(api: Api, key: string): Promise<string> {
  let id = '';
  await expect
    .poll(async () => {
      const rules = await api.get<{ id: string; key: string }[]>(`/v1/workspaces/${WS}/rules`);
      id = rules.find((r) => r.key === key)?.id ?? '';
      return id;
    })
    .not.toBe('');
  return id;
}

/** Creates a rule through the console's create dialog; ends on the rule page. Returns its id. */
export async function createRule(page: Page, api: Api, made: Made, o: { key: string; name: string; kind: RuleKind }): Promise<string> {
  await page.goto(rulesUrl());
  // visible ones only: under load the page's streamed copy can still sit in React's hidden <div id="S:0"> next to the shown one
  await expect(page.getByTestId('rules-list').or(page.getByTestId('rule-create-empty')).filter({ visible: true })).toBeVisible();
  await page.getByTestId('rule-create').or(page.getByTestId('rule-create-empty')).filter({ visible: true }).first().click();
  const dialog = page.getByTestId('rule-create-dialog');
  await dialog.getByTestId('rule-create-name').fill(o.name);
  await dialog.getByTestId('rule-create-key').fill(o.key);
  const kindLabel = { expression: /formula|expression/i, decision_table: /decision table/i, term_list: /term list/i, code: /^code/i }[o.kind];
  const kind = dialog.getByTestId('rule-create-kind');
  const tag = await kind.evaluate((el) => el.tagName.toLowerCase());
  const kindText = { expression: 'Formula', decision_table: 'Decision table', term_list: 'Term list', code: 'Code' }[o.kind];
  if (tag === 'select') await kind.selectOption(o.kind).catch(() => kind.selectOption({ label: kindText }));
  else {
    await kind.click();
    await page.getByRole('option', { name: kindLabel }).first().click();
  }
  await dialog.getByTestId('rule-create-submit').click();
  const id = await ruleIdByKey(api, o.key);
  made.ruleIds.push(id);
  if (!page.url().includes(id)) await page.goto(`${rulesUrl()}/${id}`);
  await expect(page.getByTestId('rule-main')).toBeVisible();
  return id;
}

/** Opens an existing rule's page. */
export async function openRule(page: Page, id: string): Promise<void> {
  await page.goto(`${rulesUrl()}/${id}`);
  await expect(page.getByTestId('rule-main')).toBeVisible();
}

/** JSON with object keys sorted: the draft is stored as jsonb, which does not keep the key order it was sent in. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x,
  );
}

/** Replaces the whole draft through the JSON tab and waits until the server holds it (autosave). */
export async function setDraft(page: Page, api: Api, ruleId: string, def: Definition): Promise<void> {
  const { kind: _kind, ...draft } = def as Definition & { kind?: string };
  void _kind;
  await page.getByTestId('rule-tab-json').click();
  const box = page.getByTestId('rule-json');
  await expect(box).toBeVisible();
  await box.fill(JSON.stringify(draft, null, 2));
  await box.blur();
  await expect(page.getByTestId('rule-json-error')).toHaveCount(0);
  await expect
    .poll(
      async () => {
        const d = await api.get<{ draft: { body?: unknown; params?: unknown } | null }>(`/v1/workspaces/${WS}/rules/${ruleId}`);
        return canonical([d.draft?.body, d.draft?.params]);
      },
      { message: 'the draft autosaved', timeout: 30_000 },
    )
    .toBe(canonical([draft.body, draft.params]));
  await expect(page.getByTestId('rule-save-status')).not.toHaveAttribute('data-state', 'error');
  await page.getByTestId('rule-tab-body').click();
}

/** Types a value into a Try input, using the input's own type (a datetime-local box takes the zone's local time). */
async function fillTry(page: Page, name: string, value: unknown): Promise<void> {
  const box = page.getByTestId(`rule-try-input-${name}`);
  const type = await box.getAttribute('type');
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  if (type === 'datetime-local' && typeof value === 'string' && value.endsWith('Z')) {
    // the browser runs in Asia/Kolkata (playwright.config), so the box shows IST wall time
    const d = new Date(value);
    const ist = new Date(d.getTime() + 330 * 60_000);
    text = ist.toISOString().slice(0, 16);
  }
  const tag = await box.evaluate((el) => el.tagName.toLowerCase());
  if (tag === 'select') await box.selectOption(text);
  else if (type === 'checkbox') await (value ? box.check() : box.uncheck());
  else await box.fill(text);
}

/** Runs the draft in the browser with these inputs; returns the text of the value cell. `asOf` is a date. */
export async function tryRule(page: Page, input: Record<string, unknown>, asOf?: string): Promise<string> {
  await openTool(page, 'rule-try', /try/i);
  // Try waits for the autosave ("Saving..."): the run button is disabled meanwhile.
  await expect(page.getByTestId('rule-try-saving')).toHaveCount(0);
  for (const [k, v] of Object.entries(input)) await fillTry(page, k, v);
  if (asOf) await page.getByTestId('rule-try-as-of').fill(asOf);
  const value = page.getByTestId('rule-try-value');
  const before = (await value.innerText({ timeout: 500 }).catch(() => '')).trim();
  await page.getByTestId('rule-try-run').click();
  await expect(value).toBeVisible();
  // a second run shows the previous value until the new one lands; an unchanged result is fine after the wait
  await expect.poll(async () => (await value.innerText()).trim(), { timeout: 4_000 }).not.toBe(before).catch(() => {});
  return (await value.innerText()).trim();
}

/** Asserts that Try gave this number (formatting such as ₹ and separators is ignored; the text may also show other numbers). */
export async function expectTryNumber(page: Page, input: Record<string, unknown>, expected: number, asOf?: string): Promise<string> {
  const text = await tryRule(page, input, asOf);
  expect(numbersIn(text), `Try value "${text}"`).toContain(expected);
  return text;
}

/** Runs every draft test (browser and server) and expects `n` rows, none failing on either side. */
export async function runTestsAllPass(page: Page, n: number): Promise<void> {
  await openTool(page, 'rule-tests', /tests/i);
  await expect(page.getByTestId('rule-tests-saving')).toHaveCount(0);
  await page.getByTestId('rule-tests-run').click();
  const rows = page.getByTestId('rule-test-result');
  await expect(rows).toHaveCount(n);
  for (let i = 0; i < n; i++) {
    const row = rows.nth(i);
    await expect(row).toHaveAttribute('data-local', /^(pass|passed|ok|true)$/i);
    await expect(row).toHaveAttribute('data-server', /^(pass|passed|ok|true)$/i);
  }
}

/** Sets effective-from and publishes; resolves when the console reports it, and throws with the console's error text if it refuses. */
export async function publishFrom(page: Page, effectiveFrom: string): Promise<void> {
  await openTool(page, 'rule-publish-panel', /publish/i);
  await page.getByTestId('rule-effective-from').fill(effectiveFrom);
  // The panel's readiness list wants its own test run ("Tests pass"); the Tests tool's run is a separate state.
  const run = page.getByTestId('rule-publish-run-tests');
  await expect(run).toBeEnabled();
  await run.click();
  await expect(page.getByTestId('rule-ready-tests')).toHaveAttribute('data-status', 'ok');
  const publish = page.getByTestId('rule-publish');
  await expect(publish).toBeEnabled();
  await publish.click();
  const done = page.getByTestId('rule-publish-done');
  const error = page.getByTestId('rule-publish-error');
  await expect(done.or(error)).toBeVisible();
  if (await error.isVisible()) throw new Error(`publish refused: ${(await error.innerText()).trim()}`);
}

/** Explain a stored cell: table, calculated column key and row id, then Run. Returns once the sheet shows. */
export async function explainRow(page: Page, table: TableDTO, columnKey: string, rowId: string): Promise<void> {
  // The table was made through the API after this page loaded: reload so the table list holds it.
  await page.reload();
  await expect(page.getByTestId('rule-main')).toBeVisible();
  await openTool(page, 'rule-explain', /explain/i);
  await page.getByTestId('rule-explain-table').selectOption(table.id);
  await setField(page.getByTestId('rule-explain-column'), columnKey);
  await page.getByTestId('rule-explain-row').fill(rowId);
  await page.getByTestId('rule-explain-run').click();
  await expect(page.getByTestId('rule-explain-sheet')).toBeVisible();
}

// --- API set-up (tables, rows) and the four-eyes switch ---

export async function makeModule(api: Api, made: Made, label: string): Promise<ModuleDTO> {
  made.mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_rm'), name: `E2E rules ${label} ${uniqueKey('m').slice(-6)}` });
  return made.mod;
}

export async function makeTable(api: Api, made: Made, name: string): Promise<TableDTO> {
  if (!made.mod) throw new Error('makeModule first');
  const t = await api.post<TableDTO>(`/v1/modules/${made.mod.id}/tables`, { key: uniqueKey('e2e_rt'), name: `${name} ${uniqueKey('t').slice(-6)}` });
  made.tables.push(t);
  return t;
}

/** Archives the rules and removes the tables and module a test made. Failures are logged: leftovers would leak. */
export async function cleanup(api: Api, made: Made): Promise<void> {
  const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
  for (const t of made.tables) {
    await step(`archive table ${t.id}`, () => api.post(`/v1/tables/${t.id}/archive`));
    await step(`purge table ${t.id}`, () => api.post(`/v1/tables/${t.id}/purge`));
  }
  if (made.mod) {
    const id = made.mod.id;
    await step('module', () => api.del(`/v1/modules/${id}`));
  }
  // after the columns that follow them are gone; a published rule stays (versions are history) but is archived
  for (const id of made.ruleIds) await step(`archive rule ${id}`, () => api.post(`/v1/workspaces/${WS}/rules/${id}/archive`));
}

type WorkspaceDTO = { settings?: { rules?: { publisherMustDiffer?: boolean } } };
/** Turns `settings.rules.publisherMustDiffer` on or off (workspace wide); returns the previous value so the caller can restore it. */
export async function setFourEyes(api: Api, on: boolean): Promise<boolean> {
  const ws = await api.get<WorkspaceDTO>(`/v1/workspaces/${WS}`);
  const before = ws.settings?.rules?.publisherMustDiffer === true;
  if (before !== on) await api.patch(`/v1/workspaces/${WS}`, { settings: { rules: { publisherMustDiffer: on } } });
  return before;
}

export const rowValue = async (api: Api, tableId: string, rowId: string, key: string): Promise<number | null> => {
  const d = await api.get<{ row: { values: Record<string, unknown> } }>(`/v1/tables/${tableId}/rows/${rowId}`);
  const v = d.row.values[key];
  return v === null || v === undefined ? null : Number(v);
};
