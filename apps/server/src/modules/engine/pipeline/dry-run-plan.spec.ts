import type { PipelineContext } from './pipeline-context';
import { maskSecretKeys } from '../mask-secret-keys';
import { plannedPostActionSteps } from './dry-run-plan';

// SP2-01: the plan a dry run reports for post-actions (pure; the database side is test/integration/engine_dryrun_connectors).

const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, position: 0, versionId: 'v' };
const emitter = (over: Record<string, unknown>) => ({ id: 'e1', emitOn: 'transition', transitionKey: 'approve', target: 'connector', config: { operation: 'erp.create', inputs: {} }, ...NO_HOOKS, ...over });

function ctxWith(emitters: unknown[], row: Record<string, unknown> | null = { name: 'Acme' }): PipelineContext {
  return {
    ctx: { workspaceId: 'w', requestId: 'r', actor: { kind: 'user', userId: 'u', roles: ['member'], attributes: {} } },
    run: { id: 'run1', run_no: '1', status: 'running', status_column_id: 'sc', context: {}, depth: 0, correlation_key: null, started_by: 'u', started_by_roles: [], parent_run_id: null, row_id: 'row1', table_id: 't1' },
    table: { columnsByKey: new Map([['stage', { id: 'sc', key: 'stage' }]]) },
    values: { columns: { name: 'Mapped' }, context: {} },
    version: {
      workflow: { id: 'wf1', key: 'po' },
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'normal' },
      ],
      emitters,
    },
    transition: { key: 'approve', name: 'Approve' },
    row: row ? { values: row } : null,
    // the engine's own view: every column, hidden ones included
    rowValues: { ...(row ?? {}), salary: 99000 },
    input: {},
    calls: {},
    request: { dryRun: true },
    fromStateKey: 'start',
    toStateKey: 'done',
    steps: [],
    warnings: [],
  } as unknown as PipelineContext;
}

describe('[integrations] dry run plan of post-actions', () => {
  test('a connector post-action is one skipped step with its operation and rendered inputs', () => {
    const steps = plannedPostActionSteps(ctxWith([emitter({ config: { operation: 'erp.create', inputs: { name: '$.row.name', to: '$.to.key' } } })]));
    expect(steps).toEqual([{ stage: 'post_actions', key: 'e1', status: 'skipped', message: 'dry run', durationMs: 0, planned: { emitOn: 'transition', target: 'connector', operation: 'erp.create', inputs: { name: 'Mapped', to: 'done' } } }]);
  });

  test('renders over the row after the move: mapped columns and the new status win; calls and transforms stay empty; a final state completes the run', () => {
    const p = ctxWith([emitter({ config: { operation: 'erp.create', inputs: { name: '$.row.name', stage: '$.row.stage', c: '$.calls.k.v', t: '$.transforms.x.v', st: '$.run.status' } } })]);
    (p as unknown as { calls: unknown }).calls = { k: { v: 1 } };
    (p as unknown as { transformOutputs: unknown }).transformOutputs = { x: { v: 2 } };
    expect(plannedPostActionSteps(p)[0].planned?.inputs).toEqual({ name: 'Mapped', stage: 'done', c: null, t: null, st: 'running' });
    (p.version.states[1] as { kind: string }).kind = 'final';
    expect(plannedPostActionSteps(p)[0].planned?.inputs).toMatchObject({ st: 'completed' });
  });

  test('a value mapped into a column the caller cannot see does not reach the plan', () => {
    const p = ctxWith([emitter({ config: { operation: 'erp.create', inputs: { pay: '$.row.salary', name: '$.row.name' } } })]);
    (p as unknown as { values: unknown }).values = { columns: { salary: 123456, name: 'Mapped' }, context: {} };
    expect(plannedPostActionSteps(p)[0].planned?.inputs).toEqual({ pay: null, name: 'Mapped' });
  });

  test('a rule in a condition that could not run is a warned step; a template that throws is one failed step, never an exception', () => {
    const rule = { rule: ['gone', {}] };
    const warned = plannedPostActionSteps(ctxWith([emitter({ condition: rule })]));
    expect(warned).toEqual([expect.objectContaining({ key: 'e1', status: 'warned', message: expect.stringContaining('condition could not be evaluated') })]);
    const thrower = plannedPostActionSteps(ctxWith([emitter({ target: 'notify', config: {}, payloadMapping: { x: { __proto__: null, get y(): never { throw new Error('boom') } } } })]));
    expect(thrower).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(JSON.stringify(thrower)).not.toContain('boom');
  });

  test('inputs render over the caller-visible row: a hidden column is empty, never its value', () => {
    const [s] = plannedPostActionSteps(ctxWith([emitter({ config: { operation: 'erp.create', inputs: { pay: '$.row.salary' } } })]));
    expect(s.planned?.inputs).toEqual({ pay: null });
  });

  test('other targets list no inputs (a webhook url is configuration, not echoed)', () => {
    const [s] = plannedPostActionSteps(ctxWith([emitter({ target: 'webhook', config: { url: 'https://x.test/?k=1' } })]));
    expect(s.planned).toEqual({ emitOn: 'transition', target: 'webhook' });
  });

  test('unrenderable inputs are a failed step naming the emitter operation, no throw; no emitters, none', () => {
    const huge = 'x'.repeat(300 * 1024);
    const steps = plannedPostActionSteps(ctxWith([emitter({ config: { operation: 'erp.create', inputs: { blob: huge } } })]));
    expect(steps).toEqual([expect.objectContaining({ stage: 'post_actions', status: 'failed', message: expect.stringContaining('erp.create') })]);
    expect(plannedPostActionSteps(ctxWith([]))).toEqual([]);
  });

  test('over-large rendered inputs are left out of the step, the operation stays', () => {
    const big = 'y'.repeat(20 * 1024);
    const [s] = plannedPostActionSteps(ctxWith([emitter({ config: { operation: 'erp.create', inputs: { blob: big } } })]));
    expect(s.planned).toEqual({ emitOn: 'transition', target: 'connector', operation: 'erp.create' });
  });

  test('maskSecretKeys does not over-match: author, bypass, spinner stay; apiKey, Api-Key, client_secret, X-Auth go', () => {
    expect(maskSecretKeys({ author: 'a', bypass: 'b', spinner: 's', apiKey: 'k', 'Api-Key': 'k', client_secret: 'c', 'X-Auth': 'x' })).toEqual({ author: 'a', bypass: 'b', spinner: 's', apiKey: '•••', 'Api-Key': '•••', client_secret: '•••', 'X-Auth': '•••' });
  });

  test('maskSecretKeys masks by key name at any depth and leaves other values', () => {
    expect(maskSecretKeys({ a: 1, api_key: 'k', list: [{ Password: 'p', ok: true }], deep: { x: { token: 't' } } })).toEqual({ a: 1, api_key: '•••', list: [{ Password: '•••', ok: true }], deep: { x: { token: '•••' } } });
  });
});
