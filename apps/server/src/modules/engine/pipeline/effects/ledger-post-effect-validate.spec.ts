import { CommitEffectSchema } from '@wb/types';
import type { CommitEffect, EmitterDTO, StateDTO, TransitionDTO } from '@wb/types';
import type { LedgerEnv } from '../../../ledger/ledger-post-validate';
import { ledgerExprSlots, ledgerPostFacts } from '../../../ledger/ledger-post-validate';
import type { GraphSnapshot } from '../../graph.repo';
import { effectsProblems, type EffectsEnv } from './effects-validate';

const st = (key: string, kind: StateDTO['kind']): StateDTO => ({ id: `s_${key}`, versionId: 'v1', key, name: key, kind, position: { x: 0, y: 0 }, waitsForSignal: false, color: '', assigneeRule: null, signalUrl: null });
const tr = (key: string, over: Partial<TransitionDTO> = {}): TransitionDTO => ({
  id: `t_${key}`, versionId: 'v1', formVersionId: null, key, name: key, fromStateKey: 'start', toStateKey: 'done', formId: null, inputSchema: null, isAutomatic: false, priority: 0,
  checks: [], preCalls: [], transforms: [], mappings: {}, onPrecheckFailure: null, readAs: 'actor', commitEffects: [], systemOnly: false, bulkCapable: false, optional: false,
  allowedRoles: [], condition: null, hubScope: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [], ...over,
});
const graph = (transitions: TransitionDTO[]): GraphSnapshot =>
  ({
    workflow: { id: 'w1', key: 'w1', name: 'w1' },
    version: { id: 'v1', workflowId: 'w1', version: 1, status: 'draft', inputSchema: null, runVariablesSchema: null, startFormId: null, startFormVersionId: null, publishedAt: null, publishedBy: null },
    states: [st('start', 'initial'), st('done', 'final')],
    transitions,
    emitters: [] as EmitterDTO[],
    timers: [],
    binding: null,
  }) as unknown as GraphSnapshot;

const ledger: LedgerEnv = {
  buckets: new Map([['down_payment', { currency: 'INR', archived: false }], ['available', { currency: 'INR', archived: false }], ['held', { currency: 'INR', archived: false }], ['old', { currency: 'INR', archived: true }], ['usd', { currency: 'USD', archived: false }]]),
  accounts: new Set(['cust', 'shop', '@fees']),
};
const env = (l: LedgerEnv | null = ledger): EffectsEnv => ({ tables: new Map([['T1', { id: 'T1', key: 'k_T1', archived: false, columns: [] }]]), bound: new Map(), ...(l ? { ledger: l } : {}) });
const posting = (over: Record<string, unknown> = {}, lines?: unknown[]): CommitEffect =>
  ({
    key: 'p', kind: 'ledger_post', table: '',
    ledger: { lines: lines ?? [{ account: 'cust', bucket: 'available', amount: '-500' }, { account: 'shop', bucket: 'available', amount: '500' }], ...over },
  }) as CommitEffect;
const create: CommitEffect = { key: 'c', kind: 'create_row', table: 'T1', values: {} };
const problems = (effects: CommitEffect[], e: EffectsEnv = env()) => effectsProblems(graph([tr('go', { commitEffects: effects })]), e);
const codes = (effects: CommitEffect[], e: EffectsEnv = env()): string[] => effectsProblems(graph([tr('go', { commitEffects: effects })]), e).map((p) => p.code);

describe('[integrations] ledger_post effect validation', () => {
  test('a balanced literal posting passes', () => {
    expect(codes([posting()])).toEqual([]);
  });
  test('shape: a table, target, values or transitionKey is refused', () => {
    expect(codes([{ ...posting(), table: 'T1' }])).toContain('effect_shape');
    expect(codes([{ ...posting(), values: { a: 1 } }])).toContain('effect_shape');
    expect(codes([{ ...posting(), transitionKey: 'x' }])).toContain('effect_shape');
  });
  test('a ledger on another kind is refused', () => {
    expect(codes([{ ...create, ledger: posting().ledger }])).toContain('effect_shape');
  });
  test('one line, a float amount and a blank amount are refused', () => {
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '5' }])])).toContain('effect_shape');
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '5.5' }, { account: 'shop', bucket: 'available', amount: '-5.5' }])])).toContain('ledger_amount');
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '' }, { account: 'shop', bucket: 'available', amount: '5' }])])).toContain('ledger_amount');
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '0' }, { account: 'shop', bucket: 'available', amount: '0' }])])).toContain('ledger_amount');
  });
  test('an amount past int64 is refused', () => {
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '9223372036854775808' }, { account: 'shop', bucket: 'available', amount: '-1' }])])).toContain('ledger_amount');
  });
  test('literal amounts must balance per currency; a templated amount leaves its currency unchecked', () => {
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '-500' }, { account: 'shop', bucket: 'available', amount: '400' }])])).toContain('ledger_unbalanced');
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '-500' }, { account: 'shop', bucket: 'available', amount: '{{input.amount}}' }])])).toEqual([]);
    // two currencies, each balanced on its own
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }, { account: 'cust', bucket: 'usd', amount: '-7' }, { account: 'shop', bucket: 'usd', amount: '7' }])])).toEqual([]);
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }, { account: 'cust', bucket: 'usd', amount: '-7' }, { account: 'shop', bucket: 'usd', amount: '6' }])])).toContain('ledger_unbalanced');
  });
  test('buckets must exist and be live; a line currency must equal the bucket currency', () => {
    expect(codes([posting({}, [{ account: 'cust', bucket: 'nope', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }])])).toContain('ledger_bucket_unknown');
    expect(codes([posting({}, [{ account: 'cust', bucket: 'old', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }])])).toContain('ledger_bucket_archived');
    expect(codes([posting({}, [{ account: 'cust', bucket: 'available', amount: '-5', currency: 'USD' }, { account: 'shop', bucket: 'available', amount: '5' }])])).toContain('ledger_currency_mismatch');
  });
  test('without a ledger env every literal bucket is unknown', () => {
    expect(codes([posting()], env(null))).toContain('ledger_bucket_unknown');
  });
  test('a literal account must exist unless ensureAccounts; a templated one is a run-time check', () => {
    const lines = [{ account: 'ghost', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }];
    expect(codes([posting({}, lines)])).toContain('ledger_account_unknown');
    expect(codes([posting({ ensureAccounts: true }, lines)])).toEqual([]);
    expect(codes([posting({}, [{ account: '{{row.owner}}', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }])])).toEqual([]);
  });
  test('an @external line passes once the workspace has the account and is refused ledger_account_unknown when it does not', () => {
    const lines = [{ account: 'cust', bucket: 'available', amount: '-500' }, { account: '@external', bucket: 'available', amount: '500' }];
    expect(codes([posting({}, lines)], env({ ...ledger, accounts: new Set(['cust', '@external']) }))).toEqual([]);
    expect(codes([posting({}, lines)], env({ ...ledger, accounts: new Set(['cust']) }))).toContain('ledger_account_unknown');
  });
  test('ensureAccounts never names a system account', () => {
    expect(codes([posting({ ensureAccounts: true }, [{ account: '@fees', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }])])).toContain('ledger_account_system');
  });
  test('a templated account starting with @ is refused; ensureAccounts needs a fixed non-@ prefix', () => {
    const two = (account: unknown, over: Record<string, unknown> = {}) => posting(over, [{ account, bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }]);
    expect(codes([two('@{{row.x}}')])).toContain('ledger_account_system');
    expect(codes([two('@{{row.x}}', { ensureAccounts: true })])).toContain('ledger_account_system');
    expect(codes([two('driver:{{row.id}}', { ensureAccounts: true })])).toEqual([]);
    expect(codes([two('{{row.acct}}', { ensureAccounts: true })])).toContain('ledger_account_system');
    expect(codes([two({ expr: { var: 'row.acct' } }, { ensureAccounts: true })])).toContain('ledger_account_system');
    expect(codes([two('{{row.acct}}')])).toEqual([]);
  });
  test('a literal account key is 1-200 characters', () => {
    const two = (account: string) => posting({}, [{ account, bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }]);
    expect(codes([two('x'.repeat(201))])).toContain('ledger_account_invalid');
  });
  test('idempotency key: reserved prefixes and a bare per-run value are refused; the engine namespaces the rest', () => {
    expect(codes([posting({ key: 'open:{{move_id}}' })])).toContain('ledger_key_reserved');
    expect(codes([posting({ key: 'openrev:x{{move_id}}' })])).toContain('ledger_key_reserved');
    expect(codes([posting({ key: 'manual:{{move_id}}' })])).toContain('ledger_key_reserved');
    expect(codes([posting({ key: '{{now}}' })])).toContain('ledger_key_not_unique');
    expect(codes([posting({ key: '{{input.ref}}' })])).toContain('ledger_key_not_unique');
    expect(codes([posting({ key: 'fixed' })])).toEqual([]);
    expect(codes([posting({ key: 'run-{{run.id}}' })])).toEqual([]);
    expect(codes([posting({ key: 'order-{{row.order_no}}' })])).toEqual([]);
    expect(codes([posting({ key: 'r{{run.id}}-{{move_id}}' })])).toEqual([]);
  });
  test('the schema pins the currency, bucket and key shapes and has no line tag', () => {
    const ok = (over: Record<string, unknown>, line: Record<string, unknown> = {}) =>
      CommitEffectSchema.safeParse(posting(over, [{ account: 'cust', bucket: 'available', amount: '-5', ...line }, { account: 'shop', bucket: 'available', amount: '5' }])).success;
    expect(ok({})).toBe(true);
    expect(ok({}, { currency: 'inr' })).toBe(false);
    expect(ok({}, { bucket: 'Available' })).toBe(false);
    expect(ok({}, { tag: 'x' })).toBe(false);
    expect(ok({ key: 'k'.repeat(201) })).toBe(false);
  });
  test('a reason over 500 characters is refused', () => {
    expect(codes([posting({ reason: 'x'.repeat(501) })])).toContain('effect_shape');
  });
  test('order: a ledger_post comes after every other effect; several in a row are fine', () => {
    expect(codes([create, posting()])).toEqual([]);
    expect(codes([create, posting(), { ...posting(), key: 'p2' }])).toEqual([]);
    expect(codes([posting(), create])).toContain('ledger_post_order');
    expect(codes([posting(), { ...posting(), key: 'p2' }, create])).toContain('ledger_post_order');
  });
  test('order across the fire tree: nothing runs after a ledger_post, also through a fired transition', () => {
    const fireP: CommitEffect = { key: 'f', kind: 'fire_transition', table: 'T2', target: { lookup: { column: 'code', value: 'x' } }, transitionKey: 'go2' };
    const withChild = (child: CommitEffect[]): EffectsEnv => ({
      ...env(),
      tables: new Map([['T1', { id: 'T1', key: 'k_T1', archived: false, columns: [] }], ['T2', { id: 'T2', key: 'k_T2', archived: false, columns: [{ key: 'code', type: 'text', unique: true, deletedAt: null } as never] }]]),
      bound: new Map([['T2', [{ workflowId: 'w2', workflowKey: 'w2', transitions: [{ key: 'go2', systemOnly: true, hasForm: false, hasPreCalls: false, hasTransforms: false, commitEffects: child }] }]]]),
    });
    const post = withChild([posting()]);
    expect(codes([create, fireP], post)).not.toContain('ledger_post_order');
    expect(codes([fireP], post)).not.toContain('ledger_post_order');
    // an effect after a fire whose subtree posts
    expect(codes([fireP, create], post)).toContain('ledger_post_order');
    // an own post, then a fire
    expect(codes([posting(), fireP], withChild([create]))).toContain('ledger_post_order');
    // a fired child that does something after its own post
    expect(codes([fireP], withChild([posting(), create]))).toContain('ledger_post_order');
  });
  test('two ledger_posts of one move may not share a literal key part, also through a fired child', () => {
    expect(codes([posting({ key: 'k' }), { ...posting({ key: 'k' }), key: 'p2' }])).toContain('ledger_key_duplicate');
    // the default part is the effect key, so equal effect keys across the tree collide too
    expect(codes([posting(), { ...posting(), key: 'p2' }])).toEqual([]);
    expect(codes([posting({ key: 'k-{{row.id}}' }), { ...posting({ key: 'k-{{row.id}}' }), key: 'p2' }])).toEqual([]);
  });
  test('a ledger_post effect does not make the validator look up a table', () => {
    expect(codes([posting()]).filter((c) => c === 'effect_target')).toEqual([]);
  });
  test('ledgerExprSlots finds account, amount and effectiveAt expressions only', () => {
    const e = posting({ effectiveAt: { expr: { var: 'now' } } }, [{ account: { expr: { var: 'row.a' } }, bucket: 'available', amount: { expr: { var: 'row.b' } } }, { account: 'shop', bucket: 'available', amount: '5' }]);
    expect(ledgerExprSlots(e).map((s) => s.suffix)).toEqual(['ledger.lines.0.account', 'ledger.lines.0.amount', 'ledger.effectiveAt']);
    expect(ledgerExprSlots(create)).toEqual([]);
  });
  test('ledgerPostFacts lists effect keys with literal accounts and buckets, sorted', () => {
    expect(ledgerPostFacts([create, posting({ ensureAccounts: true }, [{ account: 'shop', bucket: 'held', amount: '5' }, { account: '{{row.a}}', bucket: 'available', amount: '-5' }])])).toEqual([
      { effectKey: 'p', accounts: ['shop'], buckets: ['available', 'held'], ensureAccounts: true, kind: 'posting' },
    ]);
  });
});

describe('[integrations] ledger_post effect validation: kinds (PAY-GAP-5)', () => {
  const dp = (lines: unknown[], over: Record<string, unknown> = {}): CommitEffect => posting({ kind: 'down_payment', ...over }, lines);
  const l = (account: string, bucket: string, amount: string) => ({ account, bucket, amount });
  test('a transfer must still balance; a balanced one passes', () => {
    expect(codes([posting({ kind: 'transfer' })])).toEqual([]);
    expect(codes([posting({ kind: 'transfer' }, [l('cust', 'available', '-500'), l('shop', 'held', '400')])])).toContain('ledger_unbalanced');
  });
  test('a down payment passes in the down_payment bucket with a positive customer amount', () => {
    expect(codes([dp([l('@fees', 'down_payment', '-500'), l('cust', 'down_payment', '500')])])).toEqual([]);
  });
  test('a down payment outside the down_payment bucket is refused at publish', () => {
    expect(codes([dp([l('@fees', 'available', '-500'), l('cust', 'available', '500')])])).toContain('ledger_down_payment_shape');
    expect(codes([dp([l('@fees', 'down_payment', '-500'), l('cust', 'available', '500')])])).toContain('ledger_down_payment_shape');
  });
  test('a down payment that debits an ordinary account with a literal amount is refused at publish', () => {
    expect(codes([dp([l('@fees', 'down_payment', '500'), l('cust', 'down_payment', '-500')])])).toContain('ledger_down_payment_shape');
  });
  test('F1a: a literal down payment with every line on a system account is refused at publish (the run would refuse it)', () => {
    expect(codes([dp([l('@fees', 'down_payment', '-500'), l('@clearing', 'down_payment', '500')])])).toContain('ledger_down_payment_shape');
    // a templated account is an ordinary account at run time, so it is not this problem
    expect(codes([dp([l('@fees', 'down_payment', '-500'), l('cust:{{row.id}}', 'down_payment', '500')])])).toEqual([]);
  });
  test('F1b: a down payment with ensureAccounts is refused at publish with the run-time code ledger_account_system, once', () => {
    const ok = [l('@fees', 'down_payment', '-500'), l('cust', 'down_payment', '500')];
    // the clearing @ line already trips the generic ensureAccounts rule: one problem, not two
    expect(problems([dp(ok, { ensureAccounts: true })]).filter((x) => x.code === 'ledger_account_system')).toHaveLength(1);
    // all lines with a fixed prefix and templated amounts: only the down-payment rule can see it (red before PAY-GAP-5b)
    const r = problems([dp([l('buyer:{{row.id}}', 'down_payment', '{{row.a}}'), l('house:{{row.id}}', 'down_payment', '-{{row.a}}')], { ensureAccounts: true })]);
    expect(r.filter((x) => x.code === 'ledger_account_system').map((x) => x.path)).toEqual([expect.stringMatching(/\.ledger\.ensureAccounts$/)]);
    // the same lines without ensureAccounts, and a posting with ensureAccounts, still pass
    expect(codes([dp(ok)])).toEqual([]);
    expect(codes([posting({ ensureAccounts: true }, [l('cust', 'available', '-5'), l('shop:{{row.id}}', 'available', '5')])])).toEqual([]);
  });
  test('F1c: a templated account with a literal negative amount is refused (it renders to a debited ordinary account or to @); positive or mixed lines publish', () => {
    expect(codes([dp([l('@fees', 'down_payment', '500'), l('cust:{{row.id}}', 'down_payment', '-500')])])).toContain('ledger_down_payment_shape');
    expect(codes([dp([l('@fees', 'down_payment', '-500'), l('cust:{{row.id}}', 'down_payment', '500')])])).toEqual([]);
    expect(codes([dp([l('@fees', 'down_payment', '-800'), l('a:{{row.id}}', 'down_payment', '500'), l('cust', 'down_payment', '300')])])).toEqual([]);
    expect(codes([dp([l('@fees', 'down_payment', '-{{row.a}}'), l('cust:{{row.id}}', 'down_payment', '{{row.a}}')])])).toEqual([]);
  });
  test('a templated amount is left to the poster', () => {
    expect(codes([dp([l('@fees', 'down_payment', '-{{row.a}}'), l('cust', 'down_payment', '{{row.a}}')])])).toEqual([]);
  });
  describe('kind reversal (wb#1023)', () => {
    const rev = (ledger: Record<string, unknown> = {}): CommitEffect => ({ key: 'undo', kind: 'ledger_post', table: '', ledger: { kind: 'reversal', reverses: 'fee', reason: 'waived', ...ledger } }) as CommitEffect;
    test('a reversal names the key it undoes and a reason, and passes', () => {
      expect(codes([rev()])).toEqual([]);
      expect(codes([rev({ reverses: 'fee-{{row.month}}', reason: 'waived {{row.why}}', key: 'undo-{{row.month}}' })])).toEqual([]);
      expect(CommitEffectSchema.safeParse(rev()).success).toBe(true);
    });
    test('no reverses, no or an empty reason, and a posting\'s own fields are refused', () => {
      for (const bad of [{ reverses: undefined }, { reverses: '' }, { reason: undefined }, { reason: '' }, { lines: posting().ledger }, { effectiveAt: '{{now}}' }, { ensureAccounts: true }]) expect(codes([rev(bad)])).toContain('effect_shape');
      expect(codes([posting({ reverses: 'fee' })])).toContain('effect_shape');
    });
    test('its own key follows the same rules, and it also runs after every other effect', () => {
      expect(codes([rev({ key: 'manual:x' })])).toContain('ledger_key_reserved');
      expect(codes([rev({ key: '{{now}}' })])).toContain('ledger_key_not_unique');
      expect(codes([posting({ key: 'undo' }), rev()])).toContain('ledger_key_duplicate');
      expect(codes([rev(), create])).toContain('ledger_post_order');
    });
    test('facts (the permission check and its audit) list it', () => {
      expect(ledgerPostFacts([rev()])).toEqual([{ effectKey: 'undo', accounts: [], buckets: [], ensureAccounts: false, kind: 'reversal' }]);
    });
  });
  test('an invalid kind is a shape problem; facts carry the kind', () => {
    expect(codes([posting({ kind: 'refund' })])).toContain('effect_shape');
    expect(ledgerPostFacts([posting({ kind: 'transfer' }), posting()])[0]).toMatchObject({ kind: 'transfer' });
    expect(ledgerPostFacts([posting()])[0]).toMatchObject({ kind: 'posting' });
  });
});
