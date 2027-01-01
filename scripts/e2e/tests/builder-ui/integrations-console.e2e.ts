import { expect, test } from '@playwright/test';
import type { ConnectorDTO, ConnectorInput } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;
type Api = Awaited<ReturnType<typeof platformAs>>;
// Track O's mock upstream (scripts/mocks, `npm run mocks`): GET /pincode?pin=560001 -> {city: 'Bengaluru', ...}. The server under test
// must run with INTEGRATIONS_ALLOW_PRIVATE=true or the loopback call is refused. The URL is overridable so a track can use its own port.
const MOCKS = envUrl('MOCKS_URL');
const SECRET = 'sk_test_123';
const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const BUILDER = () => envUrl('BUILDER_URL');
const label = (p: string) => `${p} ${uniqueKey('n').slice(-7)}`;

type Endpoint = [string, string];
const CONSOLE: Endpoint[] = [
  ['/v1/workspaces/{ws}/connectors', 'get'],
  ['/v1/workspaces/{ws}/connectors', 'post'],
  ['/v1/connectors/{id}', 'get'],
  ['/v1/connectors/{id}', 'patch'],
  ['/v1/connectors/{id}', 'delete'],
  ['/v1/connectors/{id}/secret', 'put'],
  ['/v1/connectors/{id}/operations', 'get'],
  ['/v1/connectors/{id}/operations', 'post'],
  ['/v1/operations/{id}', 'patch'],
  ['/v1/connectors/{id}/calls', 'get'],
  ['/v1/integrations/execute', 'post'],
];

/** Skips (before anything is created) when the server's OpenAPI document lacks an endpoint THIS test calls, or the mock upstream is down. */
async function requireStack(endpoints: Endpoint[]) {
  const res = await fetch(`${PLATFORM}/v1/openapi.json`);
  expect(res.ok, 'GET /v1/openapi.json').toBe(true);
  const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
  const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
  const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
  const missing = endpoints.filter(([p, method]) => !have.get(norm(p))?.[method]);
  test.skip(missing.length > 0, `Task 20 waits on Track O: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  const up = await fetch(`${MOCKS}/pincode?pin=560001`).catch(() => null);
  test.skip(!up?.ok, `the mock upstream (${MOCKS}, Track O's scripts/mocks) is not running`);
}

/** Removes the connectors a test made (by id, and by the unique name for one the UI created); failures are logged, never thrown. */
async function cleanup(api: Api, made: { ids: string[]; names: string[] }) {
  const all = await api.get<ConnectorDTO[]>(`/v1/workspaces/${WS}/connectors`).catch(() => [] as ConnectorDTO[]);
  const byName = all.filter((c) => made.names.includes(c.name)).map((c) => c.id);
  for (const id of new Set([...made.ids, ...byName])) await api.del(`/v1/connectors/${id}`).catch((e: unknown) => console.warn(`e2e cleanup (connector ${id}):`, (e as Error).message));
}

test.describe('[builder-ui] integrations console @core', () => {
  test('mock connector: add the pincode operation, test it with the secret masked, see the call in the ledger', async ({ page }) => {
    await requireStack(CONSOLE);
    const api = await platformAs('alice');
    const made = { ids: [] as string[], names: [] as string[] };
    const name = label('Pincode API');
    made.names.push(name);
    try {
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/integrations`);
      await page.getByRole('button', { name: 'New connector', exact: true }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
      await dialog.getByRole('textbox', { name: 'Base URL', exact: true }).fill(MOCKS);
      await dialog.getByRole('combobox', { name: 'Authentication', exact: true }).click();
      await page.getByRole('option', { name: 'API key (header)', exact: true }).click();
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(page).toHaveURL(/\/integrations\/[0-9a-f-]{36}/);
      made.ids.push(page.url().match(/\/integrations\/([0-9a-f-]{36})/)![1]!);

      // The secret is typed into a password field and never shown back: only the state remains, and the field is empty again.
      await page.getByRole('tab', { name: 'Settings' }).click();
      const secret = page.getByLabel('New api key', { exact: true });
      await expect(secret).toHaveAttribute('type', 'password');
      await expect(secret).toHaveAttribute('autocomplete', 'new-password');
      await secret.fill(SECRET);
      await page.getByRole('button', { name: 'Save secret', exact: true }).click();
      await expect(page.getByTestId('secret-state')).toHaveText('Secret set');
      await expect(secret).toHaveValue('');
      await expect(page.locator('body')).not.toContainText(SECRET);
      expect(page.url()).not.toContain(SECRET);

      // The operation: GET /pincode?pin={{inputs.pin}}, one required input, city mapped from the body.
      await page.getByRole('tab', { name: /^Operations/ }).click();
      await page.getByRole('button', { name: 'New operation', exact: true }).first().click();
      const opDialog = page.getByRole('dialog');
      await opDialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Look up PIN code');
      await opDialog.getByRole('button', { name: 'Create', exact: true }).click();
      const editor = page.getByTestId('operation-editor');
      await editor.locator('#op-path').fill('/pincode');
      await editor.getByLabel('Query parameters', { exact: true }).fill('{"pin": "{{inputs.pin}}"}');
      await editor.getByRole('button', { name: 'Input', exact: true }).click();
      await editor.getByLabel('Input key', { exact: true }).fill('pin');
      await editor.getByLabel('Required', { exact: true }).click();
      await editor.getByRole('button', { name: 'Field', exact: true }).click();
      await editor.getByLabel('Output name', { exact: true }).fill('city');
      await editor.getByLabel('JSONPath', { exact: true }).fill('$.city');
      // Testing is blocked until the edits are saved.
      await expect(page.getByTestId('run-test')).toBeDisabled();
      await expect(page.getByTestId('test-save-first')).toBeVisible();
      await page.getByTestId('operation-save').click();
      await expect(page.getByTestId('operation-state')).toHaveText('');

      const panel = page.getByTestId('test-panel');
      await panel.locator('#test-pin').fill('560001');
      await panel.getByTestId('run-test').click();
      const result = panel.getByTestId('test-result');
      await expect(result).toBeVisible();
      const err = await result.getByTestId('test-error').textContent({ timeout: 1000 }).catch(() => null);
      if (err && /private|loopback|blocked|not allowed|ssrf/i.test(err)) test.skip(true, `the server refused the mock upstream: run it with INTEGRATIONS_ALLOW_PRIVATE=true and the mock at ${MOCKS}`);
      await expect(result.getByTestId('test-status')).toHaveText('200');
      await expect(result.getByTestId('test-output')).toContainText('Bengaluru');
      // The raw response and headers never carry the secret, and neither does anything else on the page.
      await result.getByRole('tab', { name: 'Raw body' }).click();
      await expect(result.getByTestId('test-raw')).toContainText('Bengaluru');
      await expect(result.getByTestId('test-raw')).not.toContainText(SECRET);
      await result.getByRole('tab', { name: 'Headers' }).click();
      await expect(result.getByTestId('test-headers')).not.toContainText(SECRET);
      await expect(page.locator('body')).not.toContainText(SECRET);

      // The call is in the ledger with context test, shown as text.
      await page.getByRole('tab', { name: 'Calls' }).click();
      const row = page.getByTestId('call-row').first();
      await expect(row).toContainText('look_up_pin_code');
      await expect(row.getByTestId('call-context')).toHaveText('test');
      await expect(page.locator('body')).not.toContainText(SECRET);
    } finally {
      await cleanup(api, made);
    }
  });

  test('changing the host of a connector with a secret asks first and clears the secret', async ({ page }) => {
    await requireStack(CONSOLE);
    const api = await platformAs('alice');
    const made = { ids: [] as string[], names: [] as string[] };
    const name = label('Host change');
    try {
      const body: ConnectorInput = { key: uniqueKey('e2e_c', 41), name, description: null, baseUrl: MOCKS, authType: 'bearer', authConfig: {}, defaultHeaders: {}, timeoutMs: 10_000 };
      const connector = await api.post<ConnectorDTO>(`/v1/workspaces/${WS}/connectors`, body);
      made.ids.push(connector.id);
      await api.put(`/v1/connectors/${connector.id}/secret`, { secret: SECRET });
      expect((await api.get<ConnectorDTO>(`/v1/connectors/${connector.id}`)).hasSecret).toBe(true);

      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/integrations/${connector.id}`);
      await page.getByRole('tab', { name: 'Settings' }).click();
      await expect(page.getByTestId('secret-state')).toHaveText('Secret set');

      // A path-only change saves without asking and keeps the secret.
      const url = page.locator('#cs-url');
      await url.fill(`${MOCKS}/v2`);
      await page.getByTestId('connector-save').click();
      await expect(page.getByTestId('settings-state')).toHaveText('');
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      await expect(page.getByTestId('secret-state')).toHaveText('Secret set');

      // Another origin asks first; Cancel changes nothing.
      const other = MOCKS.replace('127.0.0.1', 'localhost') === MOCKS ? MOCKS.replace('localhost', '127.0.0.1') : MOCKS.replace('127.0.0.1', 'localhost');
      await url.fill(`${other}/v2`);
      await page.getByTestId('connector-save').click();
      const ask = page.getByRole('alertdialog');
      await expect(ask).toContainText('clears it');
      await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
      // the closing dialog's overlay still covers the page until it is gone, and would catch the next click
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      expect((await api.get<ConnectorDTO>(`/v1/connectors/${connector.id}`)).baseUrl).toBe(`${MOCKS}/v2`);
      await expect(page.getByTestId('secret-state')).toHaveText('Secret set');

      // Confirming saves the new host, the server drops the secret, and the page reflects it (nothing of the secret is on the page).
      await page.getByTestId('connector-save').click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Save and clear secret', exact: true }).click();
      await expect(page.getByTestId('secret-state')).toHaveText('No secret');
      const after = await api.get<ConnectorDTO>(`/v1/connectors/${connector.id}`);
      expect(after.baseUrl).toBe(`${other}/v2`);
      expect(after.hasSecret).toBe(false);
      await expect(page.locator('body')).not.toContainText(SECRET);
    } finally {
      await cleanup(api, made);
    }
  });
});
