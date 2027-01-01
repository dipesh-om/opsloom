import { diffDocs } from './workflow-diff';
import type { WorkflowExportDoc } from './workflow-export';

const state = (key: string, over: object = {}) => ({ key, name: key, kind: 'normal' as const, position: null, waitsForSignal: false, color: null, assigneeRule: null, ...over });
const tr = (key: string, from: string | null, to: string, over: object = {}) =>
  ({ key, name: key, fromStateKey: from, toStateKey: to, formKey: null, inputSchema: null, isAutomatic: false, priority: 0, checks: [], preCalls: [], transforms: [], mappings: {}, allowedRoles: [], condition: null, hubScope: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [], onPrecheckFailure: null, readAs: 'actor' as const, commitEffects: [], systemOnly: false, bulkCapable: false, optional: false, ...over });
const doc = (over: Partial<WorkflowExportDoc> = {}): WorkflowExportDoc => ({
  format: 'wb.workflow', formatVersion: 1,
  workflow: { key: 'k', name: 'N', description: null, correlationPath: null },
  version: { inputSchema: {}, runVariablesSchema: {}, startFormKey: null, startChecks: [], startEffects: [] },
  states: [state('start', { kind: 'initial' }), state('done', { kind: 'final' })],
  transitions: [tr('finish', 'start', 'done')],
  emitters: [], timers: [],
  ...over,
} as WorkflowExportDoc);

describe('[engine] workflow diff', () => {
  test('equal docs have an empty diff', () => {
    const d = diffDocs(doc(), doc());
    expect(d.empty).toBe(true);
    expect(d.states).toEqual({ added: [], removed: [], changed: {} });
  });
  test('states and transitions are matched by key: added, removed, changed leaves', () => {
    const a = doc();
    const b = doc({
      states: [state('start', { kind: 'initial', name: 'Begin' }), state('review'), state('done', { kind: 'final' })],
      transitions: [tr('finish', 'start', 'done', { priority: 2 }), tr('go', 'start', 'review')],
    });
    const d = diffDocs(a, b);
    expect(d.empty).toBe(false);
    expect(d.states).toEqual({ added: ['review'], removed: [], changed: { start: { name: { from: 'start', to: 'Begin' } } } });
    expect(d.transitions).toEqual({ added: ['go'], removed: [], changed: { finish: { priority: { from: 0, to: 2 } } } });
    expect(diffDocs(b, a).states.removed).toEqual(['review']);
  });
  test('settings (workflow, version) diff by leaf; positions of moved states count as changes', () => {
    const d = diffDocs(doc(), doc({ workflow: { key: 'k', name: 'N2', description: null, correlationPath: null }, states: [state('start', { kind: 'initial', position: { x: 1, y: 2 } }), state('done', { kind: 'final' })] }));
    expect(d.settings).toEqual({ 'workflow.name': { from: 'N', to: 'N2' } });
    expect(d.states.changed.start).toEqual({ position: { from: null, to: { x: 1, y: 2 } } });
  });
  test('timers match by state/key; emitters by state, transition, target and position', () => {
    const timer = (over: object = {}) => ({ key: 'nudge', stateKey: 'start', afterMinutes: 60, businessHours: false, action: 'notify', transitionKey: null, roles: [], channel: 'in_app', ...over });
    const emitter = (over: object = {}) => ({ emitOn: 'state_enter', stateKey: 'done', transitionKey: null, target: 'webhook', config: { url: 'https://x.test/a' }, condition: null, payloadMapping: null, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, position: 0, ...over });
    const a = doc({ timers: [timer()] as never, emitters: [emitter()] as never });
    const b = doc({ timers: [timer({ afterMinutes: 90 })] as never, emitters: [emitter({ config: { url: 'https://x.test/b' } }), emitter({ position: 1 })] as never });
    const d = diffDocs(a, b);
    expect(d.timers.changed['start/nudge']).toEqual({ afterMinutes: { from: 60, to: 90 } });
    expect(d.emitters.added).toHaveLength(1);
    expect(Object.values(d.emitters.changed)[0]).toEqual({ 'config.url': { from: 'https://x.test/a', to: 'https://x.test/b' } });
  });
  test('masked values compare equal: a rotated secret is not a visible difference', () => {
    const emitter = (key: string) => ({ emitOn: 'state_enter', stateKey: 'done', transitionKey: null, target: 'webhook', config: { apiKey: key }, condition: null, payloadMapping: null, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, position: 0 });
    expect(diffDocs(doc({ emitters: [emitter('•••')] as never }), doc({ emitters: [emitter('•••')] as never })).empty).toBe(true);
  });
  test('two emitters with the same identity get #n keys and a __proto__ key stays data', () => {
    const e = { emitOn: 'state_enter', stateKey: 'done', transitionKey: null, target: 'webhook', config: {}, condition: null, payloadMapping: null, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, position: 0 };
    const d = diffDocs(doc(), doc({ emitters: [e, e] as never, states: [state('start', { kind: 'initial' }), state('done', { kind: 'final' }), state('__proto__')] }));
    expect(d.emitters.added).toEqual([expect.stringMatching(/\|0$/), expect.stringMatching(/\|0#1$/)]);
    expect(d.states.added).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(d.states.changed)).toBe(Object.prototype);
  });
});
