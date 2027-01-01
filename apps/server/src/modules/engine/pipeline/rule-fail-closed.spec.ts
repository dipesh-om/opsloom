import { PlatformError } from '../../../common/errors';
import { buildRoot } from '../roots';
import { planEmitters, type EmitterRow } from '../automation/emitters';
import { evaluateCheck } from './stages/checks.stage';
import { renderEffectValues } from './effects/commit-effects';
import { passesChecked } from '../templates';

// A11: a condition that errors at runtime (here an operator unknown to the evaluator) is false, never a throw, and the
// error is reported to the caller: a check blocks with the code, an emitter does not fire and says so, an effect value
// is 422 rule_error.

const root = buildRoot({ run: { id: 'r', workflowId: 'w', versionId: 'v', state: 's', context: {}, startedAt: new Date().toISOString() } as never, actor: { id: 'u', roleKey: 'member', attributes: {} } as never, row: null, input: {}, calls: {} } as never);
const BAD = { nope: [1] };
const noInvoker = { invoke: async () => { throw new Error('unused'); } };

describe('[workflows] a rule that errors at runtime fails closed (A11)', () => {
  it('passesChecked: false and errored, no throw', () => {
    expect(passesChecked(BAD, {})).toEqual({ passed: false, errored: true });
  });

  it('a check with such a rule blocks, naming the error code and no value', async () => {
    const f = await evaluateCheck({ key: 'k', label: 'Amount', rule: BAD, message: 'm', severity: 'block' } as never, root, noInvoker);
    expect(f).toMatchObject({ key: 'k', severity: 'block' });
    expect(f!.message).toContain('could not run');
    expect(f!.message).toContain('invalid_argument');
  });

  it('an emitter condition that errors does not fire and reports onRuleError', () => {
    const em = { id: 'e1', versionId: 'v', emitOn: 'state_enter', stateId: 's', transitionId: null, target: 'event', config: { eventType: 'x' }, condition: BAD, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, position: 0 } as EmitterRow;
    const errored: string[] = [];
    const plans = planEmitters([em], 'state_enter', { stateId: 's' }, root, undefined, (id) => errored.push(id));
    expect(plans).toEqual([]);
    expect(errored).toEqual(['e1']);
  });

  it('an effect {expr} value that errors is 422 rule_error', () => {
    try {
      renderEffectValues({ key: 'fx', values: { c: { expr: BAD } } } as never, root);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('rule_error');
    }
  });
});
