import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import {
  cleanup, createRule, expectTryNumber, newMade, numbersIn, publishFrom, runTestsAllPass, setDraft, setFourEyes, tryRule,
  type Definition, type RuleKind,
} from '../../support/rules-console';

// Spec §12.6 scenario 10: the four generic examples of §14.2 (neutral words only), built and tested the same way: create in
// the console, load the definition, Try, run the tests, publish. Definitions are written here (Track T's own JSON has no
// neutral examples); they follow the shapes of Track T's rules (decision table cells, term list lines).

const money = { type: 'currency' };
const NUMBER = { type: 'number' };
const v = (name: string) => ({ var: name });

const commission: Definition = {
  inputs: { sales: { ...money, required: true } },
  params: {},
  body: {
    hitPolicy: 'first',
    inputs: [{ name: 'sales', expr: v('sales') }],
    outputs: [{ name: 'rate', type: 'number' }, { name: 'commission', type: 'currency' }],
    rows: [
      { tests: [{ '<': [100000] }], outputs: [0.02, { round: [{ '*': [v('sales'), 0.02] }, 2] }] },
      { tests: [{ '<': [500000] }], outputs: [0.03, { round: [{ '*': [v('sales'), 0.03] }, 2] }] },
    ],
    default: [0.05, { round: [{ '*': [v('sales'), 0.05] }, 2] }],
  },
  output: { type: { record: { rate: 'number', commission: 'currency' } } },
  tests: [
    { name: '2,40,000 is 3%', input: { sales: 240000 }, expect: { rate: 0.03, commission: 7200 } },
    { name: '50,000 is 2%', input: { sales: 50000 }, expect: { rate: 0.02, commission: 1000 } },
    { name: '6,00,000 is 5%', input: { sales: 600000 }, expect: { rate: 0.05, commission: 30000 } },
  ],
};

const shipping: Definition = {
  inputs: { order_total: { ...money, required: true }, weight_kg: { ...NUMBER, required: true } },
  params: {},
  body: { if: [{ '>=': [v('order_total'), 999] }, 0, { '+': [40, { '*': [12, { max: [{ '-': [v('weight_kg'), 1] }, 0] }] }] }] },
  output: { type: 'number' }, // rupees: a weight-based charge is a plain number (a currency would not accept `12 * kg`)
  tests: [
    { name: '3.5 kg on 600', input: { order_total: 600, weight_kg: 3.5 }, expect: 70 },
    { name: '3.5 kg on 1,200', input: { order_total: 1200, weight_kg: 3.5 }, expect: 0 },
  ],
};

const escalation: Definition = {
  inputs: { priority: { type: 'text', required: true }, hours_open: { ...NUMBER, required: true } },
  params: {},
  body: {
    or: [
      { and: [{ '===': [v('priority'), 'high'] }, { '>': [v('hours_open'), 4] }] },
      { and: [{ '===': [v('priority'), 'urgent'] }, { '>': [v('hours_open'), 1] }] },
    ],
  },
  output: { type: 'boolean' },
  tests: [
    { name: 'high, 5 hours', input: { priority: 'high', hours_open: 5 }, expect: true },
    { name: 'urgent, 30 minutes', input: { priority: 'urgent', hours_open: 0.5 }, expect: false },
  ],
};

const discountOf = { '*': [v('subtotal'), 0.1] };
const invoice: Definition = {
  inputs: { subtotal: { ...money, required: true } },
  params: {},
  body: {
    lines: [
      { sign: 1, source: v('subtotal') },
      { sign: -1, source: discountOf, when: { '>=': [v('subtotal'), 10000] } },
      { sign: 1, source: { '*': [{ '-': [v('subtotal'), { if: [{ '>=': [v('subtotal'), 10000] }, discountOf, 0] }] }, 0.18] } },
    ],
    round: 2,
  },
  output: {
    type: { record: { total: 'currency', lines: { list: { record: { index: 'number', amount: 'currency', skipped: 'boolean' } } } } },
  },
  tests: [
    {
      name: '12,000',
      input: { subtotal: 12000 },
      expect: {
        total: 12744,
        lines: [{ index: 0, amount: 12000, skipped: false }, { index: 1, amount: -1200, skipped: false }, { index: 2, amount: 1944, skipped: false }],
      },
    },
  ],
};

test.describe('[rules] the generic examples of spec 14.2 (spec 12.6 scenario 10) @core', () => {
  const made = newMade();
  let restoreFourEyes = false;
  test.afterAll(async () => {
    const api = await platformAs('alice');
    await setFourEyes(api, restoreFourEyes);
    await cleanup(api, made);
  });

  async function build(page: import('@playwright/test').Page, name: string, kind: RuleKind, def: Definition) {
    const api = await platformAs('alice');
    const key = uniqueKey(name);
    const id = await createRule(page, api, made, { key, name: `${name} ${key.slice(-6)}`, kind });
    await setDraft(page, api, id, def);
    return id;
  }

  test.beforeAll(async () => {
    restoreFourEyes = await setFourEyes(await platformAs('alice'), false);
  });

  test('sales commission (decision table): 2,40,000 gives 3% and 7,200', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await build(page, 'sales_commission', 'decision_table', commission);
    const text = await tryRule(page, { sales: 240000 });
    expect(numbersIn(text)).toEqual(expect.arrayContaining([0.03, 7200]));
    await runTestsAllPass(page, 3);
    await publishFrom(page, '2026-01-01');
  });

  test('shipping fee (formula): 3.5 kg on 600 gives 70, on 1,200 gives 0', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await build(page, 'shipping_fee', 'expression', shipping);
    await expectTryNumber(page, { order_total: 600, weight_kg: 3.5 }, 70);
    expect(numbersIn(await tryRule(page, { order_total: 1200, weight_kg: 3.5 }))).toContain(0);
    await runTestsAllPass(page, 2);
    await publishFrom(page, '2026-01-01');
  });

  test('ticket escalation (condition): high 5 hours escalates, urgent 30 minutes does not', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await build(page, 'ticket_escalation', 'expression', escalation);
    expect(await tryRule(page, { priority: 'high', hours_open: 5 })).toMatch(/true|yes/i);
    expect(await tryRule(page, { priority: 'urgent', hours_open: 0.5 })).toMatch(/false|no\b/i);
    await runTestsAllPass(page, 2);
    await publishFrom(page, '2026-01-01');
  });

  test('invoice total (term list): 12,000 gives discount 1,200, GST 1,944, total 12,744', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await build(page, 'invoice_total', 'term_list', invoice);
    const text = await tryRule(page, { subtotal: 12000 });
    expect(numbersIn(text)).toEqual(expect.arrayContaining([12744, 1944]));
    expect(numbersIn(text).map(Math.abs)).toContain(1200);
    await runTestsAllPass(page, 1);
    await publishFrom(page, '2026-01-01');
  });
});
