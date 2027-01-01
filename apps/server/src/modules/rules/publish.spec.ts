import type { RuleDefinition } from '@wb/types';
import { RATE_LIMIT_KEY, type RouteRateLimit } from '../../common/rate-limit';
import { bindingProblems, overlay, pointerGet, RuleCallerChecks, type FollowingUsage } from './caller-checks';
import { isCalendarDate } from './dto';
import { editedBy, minEffectiveDate, publishRuleVersion, usageRefsOf, type PublishDeps } from './publish';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { TenantContext } from '../../common/request-context';
import type { RuleRunner } from './rule-runner';
import { RulesController } from './rules.controller';
import type { ConsumerKind } from './usages';

describe('[rules] minEffectiveDate', () => {
  test('the first published version may take any date', () => expect(minEffectiveDate([], '2026-10-02')).toBeNull());
  test('later versions: not before today, not before the latest published one', () => {
    expect(minEffectiveDate([{ effectiveFrom: '2026-01-01' }], '2026-10-02')).toBe('2026-10-02');
    expect(minEffectiveDate([{ effectiveFrom: '2026-01-01' }, { effectiveFrom: '2026-12-01' }], '2026-10-02')).toBe('2026-12-01');
    expect(minEffectiveDate([{ effectiveFrom: '2026-10-02' }], '2026-10-02')).toBe('2026-10-02');
  });
});

describe('[rules] usageRefsOf', () => {
  test('one ref per call of every version, prefixed with the version; pins carry their number', () => {
    const refs = usageRefsOf([
      { versionNo: 1, definition: { kind: 'expression', body: { rule: ['a_rule', {}] } } },
      { versionNo: 2, definition: { kind: 'expression', body: { '+': [{ rule: ['a_rule', {}, { version: 3 }] }, { rule: ['b_rule', {}] }] } } },
      { versionNo: 3, definition: { kind: 'code', body: { language: 'js', source: '(i) => 1' } } },
    ]);
    expect(refs).toEqual([
      { ruleKey: 'a_rule', path: 'v1:/rule', pin: null },
      { ruleKey: 'a_rule', path: 'v2:/+/0/rule', pin: 3 },
      { ruleKey: 'b_rule', path: 'v2:/+/1/rule', pin: null },
    ]);
  });
});

describe('[rules] pointerGet', () => {
  test('walks arrays and records, with escapes; a miss is undefined', () => {
    const body = { '+': [1, { 'a/b': { '~x': 5 } }] };
    expect(pointerGet(body, '/+/1/a~1b/~0x')).toBe(5);
    expect(pointerGet(body, '')).toBe(body);
    expect(pointerGet(body, '/+/9')).toBeUndefined();
    expect(pointerGet(body, '/nope/x')).toBeUndefined();
    expect(pointerGet(body, '/__proto__/x')).toBeUndefined();
  });
});

describe('[rules] bindingProblems', () => {
  const caller = (bound: Record<string, unknown>, pin?: number): RuleDefinition =>
    ({ kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { rule: ['fuel', bound, ...(pin ? [{ version: pin }] : [])] } }) as RuleDefinition;
  const inputs = (o: Record<string, unknown>) => o as RuleDefinition['inputs'];
  test('a new required input the call does not give is a problem; a default or an optional input is not', () => {
    const p = bindingProblems(caller({ km: 1 }), 'fuel', inputs({ km: { type: 'number', required: true }, days: { type: 'number', required: true } }));
    expect(p.map((x) => [x.code, x.path])).toEqual([['missing_input', '/rule']]);
    expect(bindingProblems(caller({ km: 1 }), 'fuel', inputs({ km: { type: 'number', required: true }, days: { type: 'number', required: true, default: 1 }, extra: { type: 'number', required: false } }))).toEqual([]);
  });
  test('an input the version no longer has is a problem', () => {
    const p = bindingProblems(caller({ km: 1, gone: 2 }), 'fuel', inputs({ km: { type: 'number', required: true } }));
    expect(p.map((x) => x.code)).toEqual(['unknown_input']);
  });
  test('a pinned call and calls to other rules are not looked at', () => {
    expect(bindingProblems(caller({}, 1), 'fuel', inputs({ km: { type: 'number', required: true } }))).toEqual([]);
    expect(bindingProblems(caller({}), 'other', inputs({ km: { type: 'number', required: true } }))).toEqual([]);
  });
});

describe('[rules] overlay', () => {
  test('a call that follows gets the new version; a pin and other keys go to the source', () => {
    const old = { key: 'fuel', versionNo: 1, definition: {} as RuleDefinition };
    const src = { resolve: () => old, exists: () => true };
    const next = { ruleId: 'r', key: 'fuel', versionNo: 2, definition: { kind: 'expression' } as RuleDefinition, asOf: '2026-10-02', previous: null };
    const o = overlay(src, next);
    expect(o.resolve('fuel', { asOf: '2026-10-02' })?.versionNo).toBe(2);
    expect(o.resolve('fuel', { asOf: '2026-10-02', version: 1 })?.versionNo).toBe(1);
    expect(o.resolve('mid', { asOf: '2026-10-02' })).toBe(old);
    expect(overlay({ resolve: () => null }, next).exists?.('fuel')).toBe(true);
    expect(overlay({ resolve: () => null }, next).exists?.('ghost')).toBe(false);
  });
});

describe('[rules] isCalendarDate', () => {
  test('real dates only', () => {
    for (const ok of ['2026-10-02', '2028-02-29', '1900-01-01', '2999-12-31']) expect(isCalendarDate(ok)).toBe(true);
    for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '2027-02-29', '0000-01-01', '3000-01-01', '1899-12-31', '2026-1-1', '', '2026-10-02T00:00']) expect(isCalendarDate(bad)).toBe(false);
  });
});

describe('[rules] RuleCallerChecks', () => {
  const next = { ruleId: 'r', key: 'fuel', versionNo: 2, definition: { kind: 'expression' } as RuleDefinition, asOf: '2026-10-02', previous: null };
  test('a consumer kind that follows the rule but has no registered check fails closed', async () => {
    const checks = new RuleCallerChecks({} as RuleRunner);
    const byKind = new Map<ConsumerKind, FollowingUsage[]>([['column', [{ consumerId: 'c1', consumerPath: '/calc' }]]]);
    const out = await checks.check({} as never, 'ws', byKind, next);
    expect(out).toEqual([{ kind: 'column', id: 'c1', path: '/calc', problems: [expect.objectContaining({ level: 'error', code: 'unchecked' })] }]);
  });
  test('once the kind registers a check, that check decides', async () => {
    const checks = new RuleCallerChecks({} as RuleRunner);
    checks.register('column', async () => []);
    const byKind = new Map<ConsumerKind, FollowingUsage[]>([['column', [{ consumerId: 'c1', consumerPath: '/calc' }]]]);
    expect(await checks.check({} as never, 'ws', byKind, next)).toEqual([]);
  });
});

describe('[rules] routes that run rule code are rate limited per caller', () => {
  test.each(['tryDraft', 'runDraftTests', 'publish'] as const)('%s', (name) => {
    const meta = Reflect.getMetadata(RATE_LIMIT_KEY, RulesController.prototype[name]) as RouteRateLimit | undefined;
    expect(meta).toMatchObject({ perCaller: true });
    expect(meta!.capacity).toBeGreaterThan(0);
  });
});

describe('[rules] editedBy (four-eyes over every editor)', () => {
  test('any editor of the draft counts, not only the last', () => {
    expect(editedBy({ editors: ['a', 'b'], edited_by: 'b' }, 'a')).toBe(true);
    expect(editedBy({ editors: ['a', 'b'], edited_by: 'b' }, 'b')).toBe(true);
  });
  test('someone who never edited is not an editor', () => expect(editedBy({ editors: ['a', 'b'], edited_by: 'b' }, 'c')).toBe(false));
  test('a draft stored before editors existed falls back to its last editor', () => {
    expect(editedBy({ editors: [], edited_by: 'a' }, 'a')).toBe(true);
    expect(editedBy({ editors: null, edited_by: null }, 'a')).toBe(false);
  });
});

describe('[rules] publishing has no option to skip four-eyes', () => {
  const user = { workspaceId: 'w', actor: { kind: 'user', userId: 'u', roles: [], attributes: {} }, requestId: 'r' } as TenantContext;
  test('publishRuleVersion takes no options argument, and the former one is a type error', async () => {
    expect(publishRuleVersion.length).toBe(5);
    const tx = new Proxy({}, { get: () => { throw new Error('went on to read the database'); } }) as unknown as Transaction<DB>;
    // @ts-expect-error `publisherMustDiffer` is no longer accepted; it is ignored, not honoured, and the call goes on to the normal checks
    await expect(publishRuleVersion(tx, user, {} as PublishDeps, 'r1', { effectiveFrom: '2026-01-01' }, { publisherMustDiffer: false })).rejects.toThrow('went on to read the database');
  });
});
