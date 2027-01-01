import type { WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { redactGraph, redactWorkflow } from './graph-redact';

const version = (id: string, status: 'draft' | 'published' | 'archived') => ({
  id, workflowId: 'w', version: 1, status, inputSchema: null, runVariablesSchema: null, startFormId: null, startFormVersionId: null, publishedAt: null, publishedBy: null,
  startChecks: [{ key: 'c', label: 'c', expr: 'secret' }], startEffects: [{ kind: 'x' }],
});
const summary = { id: 'w', key: 'k', name: 'n', draftVersionId: 'd', publishedVersionId: 'p' };

describe('[security] graph-redact', () => {
  test('redactWorkflow drops drafts, the draft pointer and start checks/effects', () => {
    const w = { ...summary, correlationPath: null, versions: [version('d', 'draft'), version('p', 'published'), version('a', 'archived')] } as unknown as WorkflowDTO;
    const r = redactWorkflow(w);
    expect(r.versions.map((v) => v.id)).toEqual(['p', 'a']);
    expect(r.draftVersionId).toBeNull();
    expect(r.versions.every((v) => v.startChecks === undefined && v.startEffects === undefined)).toBe(true);
    expect(w.versions).toHaveLength(3); // input untouched
  });

  test('redactGraph empties emitters, signal URLs, checks, pre-calls, transforms, mappings, effects; keeps the shape', () => {
    const g = {
      workflow: summary,
      version: version('p', 'published'),
      states: [{ id: 's', key: 'start', name: 'Start', signalUrl: 'https://x/signal/tok' }],
      transitions: [{ id: 't', key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', checks: [{ expr: 'secret' }], preCalls: [{ a: 1 }], transforms: [{ b: 1 }], mappings: { c: 1 }, onPrecheckFailure: { notify: ['x'] }, commitEffects: [{ d: 1 }], allowedRoles: ['secretrole'], condition: { expr: 'secretcond' }, fourEyes: { on: true }, escalationRoles: ['secretesc'] }],
      emitters: [{ id: 'e', target: 'webhook', config: { url: 'https://hook' } }],
      timers: [{ id: 'tm', roles: ['secrettimer'] }],
      binding: { tableId: 'tb', startCondition: { expr: 'secretbind' }, startChecks: [{ expr: 'secretbind' }], startEffects: [{ k: 'secretbind' }] },
    } as unknown as WorkflowGraphDTO;
    const r = redactGraph(g);
    expect(r.states[0]).toMatchObject({ key: 'start', signalUrl: null });
    expect(r.transitions[0]).toMatchObject({ key: 'go', fromStateKey: 'start', toStateKey: 'done', checks: [], preCalls: [], transforms: [], mappings: {}, onPrecheckFailure: null, commitEffects: [], allowedRoles: [], condition: null, fourEyes: null, escalationRoles: [] });
    expect(r.timers[0].roles).toEqual([]);
    expect(r.binding).toMatchObject({ tableId: 'tb', startCondition: null, startChecks: [], startEffects: [] });
    expect(r.emitters).toEqual([]);
    expect(r.workflow.draftVersionId).toBeNull();
    expect(JSON.stringify(r)).not.toMatch(/secret|hook|signal\/tok/);
    expect(g.emitters).toHaveLength(1); // input untouched
  });
});
