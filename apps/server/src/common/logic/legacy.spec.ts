import { Logger } from '@nestjs/common';
import { evalLegacy, passesLegacyChecked, unknownLogicOpsV2, usesNewOps } from './legacy';

const OLD_ONLY = { '+': [0.1, 0.2] };

describe('[rules] evalLegacy', () => {
  it('[rules] evalLegacy keeps the old evaluator for old-only expressions', () => {
    // Task 66 switched @wb/forms/logic to the decimal evaluator (forms and workflows); only Inflow keeps json-logic-js
    expect(evalLegacy(OLD_ONLY, {}, { dialect: 'forms' }).value).toBe(0.3);
    expect(evalLegacy(OLD_ONLY, {}, { dialect: 'inflow' }).value).toBe(0.30000000000000004);
  });

  it('routes expressions with new operators through @wb/logic', () => {
    const rules = { resolve: () => null } as never;
    const r = evalLegacy({ rule: ['missing_rule'] }, {}, { dialect: 'forms', rules });
    expect(r.errors.length).toBeGreaterThan(0);
    const p = evalLegacy({ param: ['x'] }, {}, { dialect: 'forms' });
    expect(p.errors.length).toBeGreaterThan(0);
  });

  it('usesNewOps looks inside nested operands and arrays, not literal objects', () => {
    expect(usesNewOps({ and: [{ '==': [1, 1] }, { rule: ['x'] }] }, 'inflow')).toBe(true);
    expect(usesNewOps({ and: [{ '==': [1, 1] }, { '>': [{ var: 'a' }, 2] }] }, 'inflow')).toBe(false);
    expect(usesNewOps({ a: 1, rule: 2 }, 'inflow')).toBe(false);
    expect(usesNewOps(null, 'inflow')).toBe(false);
    // A11: the forms dialect always runs on @wb/logic
    expect(usesNewOps({ '==': [1, 1] }, 'forms')).toBe(true);
    expect(usesNewOps({ map: [{ var: 'xs' }, { var: '' }] }, 'inflow')).toBe(false);
  });

  it('passesLegacyChecked uses the truthiness of the dialect', () => {
    expect(passesLegacyChecked({ var: 'a' }, { a: 0 }, { dialect: 'forms' }).passed).toBe(false);
    expect(passesLegacyChecked({ '==': [{ var: 'a' }, 1] }, { a: 1 }, { dialect: 'inflow' }).passed).toBe(true);
    expect(passesLegacyChecked({ '==': [{ var: 'a' }, 1] }, { a: 1 }, { dialect: 'forms' }).passed).toBe(true);
  });

  it('the inflow path still refuses prototype access', () => {
    expect(evalLegacy({ var: 'constructor' }, {}, { dialect: 'inflow' }).value).toBeNull();
  });
});

describe('[rules] evalLegacy edge cases', () => {
  it('a var default is scanned for operators, as before', () => {
    expect(unknownLogicOpsV2({ var: ['a', { nope: [1] }] })).toEqual(['nope']);
    expect(unknownLogicOpsV2({ var: [{ nope: [1] }] })).toEqual(['nope']);
  });
  it('an operator unknown to the inflow evaluator still throws', () => {
    expect(() => evalLegacy({ log: [1] }, {}, { dialect: 'inflow' })).toThrow();
  });
  it('A11: a forms operator unknown at runtime is an error value, not a throw; the condition is false', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000); // past any earlier log of the same message
    const start = Date.now();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const r = evalLegacy({ nope: [1] }, {}, { dialect: 'forms' });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(passesLegacyChecked({ nope: [1] }, {}, { dialect: 'forms' })).toEqual({ passed: false, errored: true });
    // the error is recorded in the log with its code, never the values
    evalLegacy({ nope: ['secret-value'] }, {}, { dialect: 'forms' });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/forms rule error: invalid_argument/));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('secret-value');
    // the same error again within a minute is not logged again; a minute later it is
    evalLegacy({ nope: [2] }, {}, { dialect: 'forms' });
    expect(warn).toHaveBeenCalledTimes(1);
    now.mockReturnValue(start + 61_000);
    evalLegacy({ nope: [3] }, {}, { dialect: 'forms' });
    expect(warn).toHaveBeenCalledTimes(2);
    now.mockRestore();
    warn.mockRestore();
  });
});

describe('[rules] unknownLogicOpsV2 and passesLegacyChecked', () => {
  const call = { rule: ['r', { amount: { var: 'row.a' } }] };
  it('[rules] accepts rule, param and v2 operators; still reports unknown ones', () => {
    expect(unknownLogicOpsV2(call)).toEqual([]);
    expect(unknownLogicOpsV2({ and: [call, { '>': [{ param: ['p'] }, 1] }] })).toEqual([]);
    expect(unknownLogicOpsV2({ and: [call, { regex: [1] }] })).toEqual(['regex']);
    expect(unknownLogicOpsV2({ rule: ['r', { amount: { nope: [1] } }] })).toEqual(['nope']);
  });
  it('[rules] an old-only expression answers exactly as unknownLogicOps', () => {
    expect(unknownLogicOpsV2({ and: [{ '==': [1, 1] }, { foo: [] }] })).toEqual(['foo']);
    expect(unknownLogicOpsV2({ '==': [1, 1] })).toEqual([]);
  });
  it('[rules] passesLegacyChecked tells an error from false', () => {
    expect(passesLegacyChecked({ '==': [1, 2] }, {}, { dialect: 'forms' })).toEqual({ passed: false, errored: false });
    expect(passesLegacyChecked({ rule: ['missing'] }, {}, { dialect: 'forms', rules: { resolve: () => null } as never })).toEqual({ passed: false, errored: true });
  });
});

describe('[rules] forms rules keep the old no-caps limits', () => {
  it('computes a deep expression and a large text, as the forms evaluator did before A11', () => {
    let deep: unknown = true;
    for (let i = 0; i < 70; i++) deep = { and: [deep, true] };
    expect(passesLegacyChecked(deep, {}, { dialect: 'forms' })).toEqual({ passed: true, errored: false });
    const big = 'x'.repeat(60_000);
    const r = evalLegacy({ cat: [big, big, big] }, {}, { dialect: 'forms' });
    expect(r.errors).toEqual([]);
    expect((r.value as string).length).toBe(180_000);
  });
});
