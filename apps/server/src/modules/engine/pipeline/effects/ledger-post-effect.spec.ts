import type { CommitEffect } from '@wb/types';
import { workflowKey, LedgerWorkflowPost } from '../../../ledger/ledger-workflow-post';
import { amountMinor, plannedLedgerPostStep, renderLedgerPost, type RenderedLedgerPost } from './ledger-post-effect';

const effect = (ledger: Record<string, unknown>, key = 'pay'): CommitEffect => ({ key, kind: 'ledger_post', table: '', ledger } as CommitEffect);
const lines = (a: unknown = '-{{row.amount}}', b: unknown = '{{row.amount}}', acct: unknown = 'driver:{{row.driver}}') => [
  { account: 'cust', bucket: 'available', amount: a },
  { account: acct, bucket: 'available', amount: b },
];
/** A rendered post with lines (not a reversal). */
const renderPost = (...a: Parameters<typeof renderLedgerPost>): RenderedLedgerPost => renderLedgerPost(...a) as RenderedLedgerPost;
const root = { row: { amount: '500', driver: 'd1', acct: '@fees', n: 500 }, run: { id: 'r1' } };

describe('[engine] ledger_post effect: rendering', () => {
  test('amounts render to integer minor units; floats, blanks, zero and unsafe numbers are refused', () => {
    expect(amountMinor('500', 'e')).toBe('500');
    expect(amountMinor('-12', 'e')).toBe('-12');
    expect(amountMinor(500, 'e')).toBe('500');
    for (const bad of ['5.5', '', '0', '-0', '01', 5.5, 0, null, undefined, 2 ** 60, '1e3', ' 5', {}]) expect(() => amountMinor(bad, 'e')).toThrow();
  });
  test('lines, key part and reason render over the root; the default key part is the effect key', () => {
    const r = renderPost(effect({ lines: lines('-{{row.amount}}'), reason: 'payout {{row.driver}}' }), root, '7');
    expect(r.keyPart).toBe('pay');
    expect(r.reason).toBe('payout d1');
    expect(r.lines.map((l) => [l.account, l.amountMinor, l.templated])).toEqual([['cust', '-500', false], ['driver:d1', '500', true]]);
  });
  test('{{move_id}} is readable in the key template', () => {
    expect(renderPost(effect({ lines: lines(), key: 'p-{{row.driver}}-{{move_id}}' }), root, '7').keyPart).toBe('p-d1-7');
  });
  test('an {expr} amount renders; a failing amount fails without quoting values', () => {
    const e = effect({ lines: [{ account: 'cust', bucket: 'available', amount: { expr: { '*': [{ var: 'row.n' }, -1] } } }, { account: 'shop', bucket: 'available', amount: { expr: { var: 'row.n' } } }] });
    expect(renderPost(e, root, '1').lines.map((l) => l.amountMinor)).toEqual(['-500', '500']);
    expect(() => renderPost(effect({ lines: lines('{{row.nope}}', '5') }), root, '1')).toThrow(/did not render/);
  });
  test('a rendered @ account from a template is refused; a literal @ account is allowed', () => {
    expect(() => renderPost(effect({ lines: lines('-5', '5', '{{row.acct}}') }), root, '1')).toThrow(/system account/);
    expect(renderPost(effect({ lines: lines('-5', '5', '@fees') }), root, '1').lines[1]).toMatchObject({ account: '@fees', templated: false });
  });
  test('ensureAccounts refuses any @ account and an over-long or blank key part', () => {
    expect(() => renderPost(effect({ ensureAccounts: true, lines: lines('-5', '5', '@fees') }), root, '1')).toThrow(/system account/);
    expect(() => renderPost(effect({ lines: lines('-5', '5'), key: '{{row.nope}}' }), root, '1')).toThrow();
    expect(() => renderPost(effect({ lines: lines('-5', '5'), key: 'x'.repeat(201) }), root, '1')).toThrow(/idempotency key part/);
  });
  test('effectiveAt and reason must render to text when present', () => {
    expect(() => renderPost(effect({ lines: lines('-5', '5'), effectiveAt: '{{row.nope}}' }), root, '1')).toThrow();
    expect(renderPost(effect({ lines: lines('-5', '5'), effectiveAt: '2026-01-02T03:04:05Z' }), root, '1').effectiveAt).toBe('2026-01-02T03:04:05Z');
  });
  test('the engine key is wf:{run}:{move}:{part}', () => {
    expect(workflowKey('r1', '7', 'pay')).toBe('wf:r1:7:pay');
    expect(workflowKey('r1', '7', 'pay', 'transfer')).toBe('wf:r1:7:pay');
    expect(workflowKey('r1', '7', 'pay', 'down_payment')).toBe('dp:wf:r1:7:pay');
    expect(() => LedgerWorkflowPost.check({ keyPart: '', lines: [], ensureAccounts: false })).toThrow();
  });
});

describe('[engine] ledger_post effect: kind (PAY-GAP-5)', () => {
  test('kind is carried to the rendered post only when authored', () => {
    expect('kind' in renderPost(effect({ lines: lines('-5', '5') }), root, '1')).toBe(false);
    for (const kind of ['posting', 'transfer', 'down_payment']) expect(renderPost(effect({ lines: lines('-5', '5'), kind }), root, '1').kind).toBe(kind);
  });
  test('the dry run shows the kind and the dp: key preview of a down payment', () => {
    const t = plannedLedgerPostStep(effect({ lines: lines('-5', '5'), kind: 'transfer' }), root, '7');
    expect(t.planned?.inputs).toMatchObject({ key: 'wf:{run_id}:7:pay', kind: 'transfer' });
    const d = plannedLedgerPostStep(effect({ lines: lines('-5', '5'), kind: 'down_payment' }), root, '7');
    expect(d.planned?.inputs).toMatchObject({ key: 'dp:wf:{run_id}:7:pay', kind: 'down_payment' });
  });
  test('the longest down payment key fits the poster limit of 300', () => {
    expect(workflowKey('00000000-0000-0000-0000-000000000000', '9999999999', 'x'.repeat(200), 'down_payment').length).toBeLessThanOrEqual(300);
  });
});

describe('[engine] ledger_post effect: dry-run plan', () => {
  test('a planned step carries the rendered lines and the key preview, nothing else', () => {
    const s = plannedLedgerPostStep(effect({ lines: lines(), reason: 'r' }), root, '7');
    expect(s).toMatchObject({ key: 'effect:pay', status: 'skipped', planned: { emitOn: 'transition', target: 'ledger_post' } });
    expect(s.planned?.inputs).toEqual({ key: 'wf:{run_id}:7:pay', reason: 'r', lines: [{ account: 'cust', bucket: 'available', amountMinor: '-500' }, { account: 'driver:d1', bucket: 'available', amountMinor: '500' }] });
  });
  test('an unrenderable amount is a failed step, not a throw', () => {
    const s = plannedLedgerPostStep(effect({ lines: lines('{{row.nope}}', '5') }), root, '7');
    expect(s.status).toBe('failed');
    expect(s.planned).toBeUndefined();
  });
});

describe('[engine] ledger_post effect: kind reversal (wb#1023)', () => {
  const rev = (over: Record<string, unknown> = {}): CommitEffect => effect({ kind: 'reversal', reverses: 'fee-{{row.driver}}', reason: 'waived for {{row.driver}}', ...over }, 'undo');
  test('the key it undoes, its own key and the reason render over the root', () => {
    expect(renderLedgerPost(rev(), root, '7')).toEqual({ kind: 'reversal', keyPart: 'undo', reverses: 'fee-d1', reason: 'waived for d1' });
  });
  test('an empty reverses or reason is refused: a reversal must say what and why', () => {
    expect(() => renderLedgerPost(rev({ reverses: '{{row.nope}}' }), root, '1')).toThrow(/did not render/);
    expect(() => renderLedgerPost(rev({ reason: '{{row.nope}}' }), root, '1')).toThrow(/did not render/);
  });
  test('the dry run shows what would be reversed, and no lines', () => {
    const t = plannedLedgerPostStep(rev(), root, '7');
    expect(t.status).toBe('skipped');
    expect(t.planned?.inputs).toEqual({ key: 'wf:{run_id}:7:undo', kind: 'reversal', reverses: 'fee-d1', reason: 'waived for d1' });
  });
});
