import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ColumnDTO, EmitterDTO, Problem, StateDTO, TransitionDTO, TypeSchema } from '@wb/types';
import type { GraphSnapshot } from './graph.repo';
import { toReport } from './validate.service';
import { canaryRoot, correlationColumnOf, validateGraph, type ValidateEnv } from './validate';
import { buildRoot } from './roots';

const st = (key: string, kind: StateDTO['kind'], over: Partial<StateDTO> = {}): StateDTO => ({
  id: `s_${key}`, versionId: 'v1', key, name: key, kind, position: { x: 0, y: 0 }, waitsForSignal: false, color: '', assigneeRule: null, signalUrl: null, ...over,
});
const tr = (key: string, from: string, to: string, over: Partial<TransitionDTO> = {}): TransitionDTO => ({
  id: `t_${key}`, versionId: 'v1', formVersionId: null, key, name: key, fromStateKey: from, toStateKey: to, formId: null, inputSchema: null, isAutomatic: false, priority: 0,
  checks: [], preCalls: [], transforms: [], mappings: {}, onPrecheckFailure: null, readAs: 'actor', commitEffects: [], systemOnly: false, bulkCapable: false, optional: false,
  allowedRoles: [], condition: null, hubScope: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [], ...over,
});
const pc = (operation: string, over: Record<string, unknown> = {}) => ({ key: 'p1', operation, inputs: {}, map: {}, pass: true, message: 'm', timeoutMs: 5000, maxAgeMinutes: 10, ...over });
const em = (over: Partial<EmitterDTO> = {}): EmitterDTO => ({
  id: 'e1', versionId: 'v1', emitOn: 'state_enter', stateKey: 'done', target: 'event', config: { eventType: 'po.paid' }, condition: null, payloadMapping: {}, retry: null, onFailure: null,
  writeBack: null, transform: null, enabled: true, ...over,
});
const num: TypeSchema = { type: 'number', 'x-wb-type': 'number' };
const text: TypeSchema = { type: 'string', 'x-wb-type': 'text' };

const base = [st('start', 'initial'), st('done', 'final')];
const graph = (over: { states?: StateDTO[]; transitions?: TransitionDTO[]; emitters?: EmitterDTO[]; binding?: GraphSnapshot['binding']; version?: Partial<GraphSnapshot['version']> } = {}): GraphSnapshot =>
  ({
    workflow: { id: 'w1', key: 'po', name: 'PO' },
    version: { id: 'v1', workflowId: 'w1', version: 1, status: 'draft', inputSchema: null, runVariablesSchema: null, startFormId: null, startFormVersionId: null, publishedAt: null, publishedBy: null, ...over.version },
    states: over.states ?? base,
    transitions: over.transitions ?? [tr('go', 'start', 'done')],
    emitters: over.emitters ?? [],
    timers: [],
    binding: over.binding ?? null,
  }) as unknown as GraphSnapshot;

const baseEnv: ValidateEnv = {
  roles: new Set(['admin', 'buyer']),
  attributes: new Set(['region']),
  operations: new Map([
    ['erp.create_vendor', { readOnly: false, inputSchema: {} as TypeSchema, outputSchema: {} as TypeSchema }],
    ['erp.credit', { readOnly: true, inputSchema: {} as TypeSchema, outputSchema: {} as TypeSchema }],
  ]),
  eventTypes: new Map<string, TypeSchema | null>([['po.paid', { type: 'object', 'x-wb-type': 'object', properties: { total: num }, required: ['total'] } as TypeSchema]]),
  tableColumns: null,
  signalKeys: [],
  tables: new Map(),
  guard: { allowPrivate: false },
  loopPath: null,
  heldStateKeys: new Map(),
  publishedStateKeys: null,
  functionProblems: [],
  formProblems: [],
};
const run = (g: GraphSnapshot, env: ValidateEnv = baseEnv): Problem[] => validateGraph(g, env);
const codes = (g: GraphSnapshot, env: ValidateEnv = baseEnv): string[] => run(g, env).map((p) => `${p.level}:${p.code}`);

describe('[workflows] validateGraph', () => {
  test('a clean graph has no problems', () => expect(run(graph())).toEqual([]));

  test('v2 structural checks', () => {
    expect(codes(graph({ states: [st('a', 'normal'), st('z', 'final')], transitions: [] }))).toContain('error:no_initial');
    expect(codes(graph({ states: [st('s', 'initial')], transitions: [] }))).toContain('error:no_final');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done'), tr('back', 'done', 'start')] }))).toContain('error:final_has_exits');
    expect(codes(graph({ states: [...base, st('orphan', 'normal')] }))).toEqual(expect.arrayContaining(['warning:unreachable', 'warning:dead_end']));
    expect(codes(graph(), { ...baseEnv, signalKeys: ['nope'] })).toContain('error:signal_missing_transition');
    expect(codes(graph(), { ...baseEnv, signalKeys: ['go'] })).not.toContain('error:signal_missing_transition');
    expect(codes(graph(), { ...baseEnv, loopPath: ['po', 'vendor', 'po'] })).toContain('warning:emitter_loop');
  });

  test('reachability follows transitions from the initial state, and a from-anywhere transition (no from state) counts for every state', () => {
    const g = graph({ states: [...base, st('mid', 'normal'), st('lost', 'normal')], transitions: [tr('a', 'start', 'mid'), tr('b', 'mid', 'done'), tr('any', '', 'lost'), tr('c', 'lost', 'done')] });
    expect(codes(g)).toEqual([]);
    const h = graph({ states: [...base, st('mid', 'normal'), st('island', 'normal')], transitions: [tr('a', 'start', 'mid'), tr('b', 'mid', 'done'), tr('x', 'island', 'done')] });
    expect(run(h).filter((p) => p.code === 'unreachable')).toEqual([expect.objectContaining({ level: 'warning', path: 'states.island' })]);
  });

  test('invalid_schema: a transition input schema, the version schemas', () => {
    const bad = { type: 'wat' } as unknown as TypeSchema;
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { inputSchema: bad })] }))).toContain('error:invalid_schema');
    expect(codes(graph({ version: { inputSchema: bad } }))).toContain('error:invalid_schema');
    expect(codes(graph({ version: { runVariablesSchema: bad } }))).toContain('error:invalid_schema');
  });

  test('form_unpublished and function_unpublished come from the precomputed env problems', () => {
    const fp: Problem = { level: 'error', code: 'form_unpublished', message: 'f', path: 'transitions.go.formId' };
    const fn: Problem = { level: 'error', code: 'function_unpublished', message: 'fn', path: 'transitions.go.checks.c' };
    expect(codes(graph(), { ...baseEnv, formProblems: [fp], functionProblems: [fn] })).toEqual(expect.arrayContaining(['error:form_unpublished', 'error:function_unpublished']));
  });

  test('v3 checks: roles, attributes, logic ops', () => {
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { allowedRoles: ['ghost'] })] }))).toContain('error:unknown_role');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { escalationRoles: ['ghost'] })] }))).toContain('error:unknown_role');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { allowedRoles: ['buyer'] })] }))).toEqual([]);
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { condition: { '==': [{ var: 'actor.attributes.planet' }, 'x'] } })] }))).toContain('error:unknown_attribute');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { condition: { '==': [{ var: 'actor.attributes.region' }, 'x'] } })] }))).toEqual([]);
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { condition: { '==': [{ var: ['actor.attributes.planet', 'x'] }, 'x'] } })] }))).toContain('error:unknown_attribute');
    const rule = { regex: [1] };
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { checks: [{ key: 'c', label: 'C', rule, message: 'm', severity: 'block' }] })] }))).toContain('error:unknown_logic_op');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { condition: rule })] }))).toContain('error:unknown_logic_op');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc('erp.credit', { pass: rule })] })] }))).toContain('error:unknown_logic_op');
    expect(codes(graph({ emitters: [em({ condition: rule })] }))).toContain('error:unknown_logic_op');
  });

  test('check_shape: exactly one of rule / function', () => {
    const fn = { functionId: 'f', versionId: null, bindings: [] };
    const both = { key: 'c', label: 'C', rule: true, function: fn, message: 'm', severity: 'block' as const };
    const none = { key: 'd', label: 'D', message: 'm', severity: 'block' as const };
    expect(run(graph({ transitions: [tr('go', 'start', 'done', { checks: [both] })] }))).toEqual([expect.objectContaining({ level: 'error', code: 'check_shape', path: 'transitions.go.checks.c' })]);
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { checks: [none] })] }))).toContain('error:check_shape');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { checks: [{ ...none, rule: false }] })] }))).toEqual([]); // false is a rule
  });

  test('pre-calls: unknown operation, not read-only, timeout above 10000', () => {
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc('erp.create_vendor')] })] }))).toContain('error:precall_not_read_only');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc('erp.credit', { timeoutMs: 20000 })] })] }))).toContain('error:precall_timeout');
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc('erp.credit', { timeoutMs: 10000 })] })] }))).toEqual([]);
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc('erp.nope')] })] }))).toEqual(['error:unknown_operation']);
  });

  test('a connector emitter must name a known operation (it need not be read-only)', () => {
    const c = (operation: string) => graph({ emitters: [em({ target: 'connector', config: { operation }, emitOn: 'transition', stateKey: undefined, transitionKey: 'go' })] });
    expect(codes(c('erp.create_vendor'))).toEqual([]);
    expect(codes(c('erp.nope'))).toEqual(['error:unknown_operation']);
  });

  test('an event emitter must name a known event type', () => {
    expect(codes(graph({ emitters: [em({ config: { eventType: 'po.gone' } })] }))).toEqual(['error:unknown_event_type']);
    expect(codes(graph({ emitters: [em({ enabled: false, config: { eventType: 'po.gone' } })] }))).toEqual([]);
  });

  test('emitter_config: webhook needs a public https url (static check, no DNS)', () => {
    const w = (config: Record<string, unknown>) => graph({ emitters: [em({ target: 'webhook', config })] });
    expect(codes(w({ url: 'https://example.com/hook' }))).toEqual([]);
    expect(codes(w({}))).toEqual(['error:emitter_config']);
    expect(codes(w({ url: 'http://example.com/hook' }))).toEqual(['error:emitter_config']);
    expect(codes(w({ url: 'https://127.0.0.1/hook' }))).toEqual(['error:emitter_config']);
    expect(codes(w({ url: 'not a url' }))).toEqual(['error:emitter_config']);
    expect(codes(w({ url: 'http://x' }), { ...baseEnv, guard: { allowPrivate: true } })).toEqual([]);
    expect(codes(graph({ emitters: [em({ enabled: false, target: 'webhook', config: {} })] }))).toEqual([]);
  });

  test('emitter_config: notify recipient and title', () => {
    const n = (config: Record<string, unknown>, env: ValidateEnv = baseEnv) => codes(graph({ emitters: [em({ target: 'notify', config })] }), env);
    const bound: ValidateEnv = { ...baseEnv, tableColumns: [{ key: 'owner', type: 'member', deletedAt: null }, { key: 'name', type: 'text', deletedAt: null }] as unknown as ColumnDTO[] };
    expect(n({ to: { kind: 'admins' }, title: 'Hi' })).toEqual([]);
    expect(n({ to: { kind: 'role', value: 'buyer' }, title: 'Hi' })).toEqual([]);
    expect(n({ to: { kind: 'role', value: 'ghost' }, title: 'Hi' })).toEqual(['error:unknown_role']);
    expect(n({ to: { kind: 'nobody' }, title: 'Hi' })).toEqual(['error:emitter_config']);
    expect(n({ to: { kind: 'user' }, title: 'Hi' })).toEqual(['error:emitter_config']);
    expect(n({ to: { kind: 'user', value: 'nope' }, title: 'Hi' })).toEqual(['error:emitter_config']);
    expect(n({ to: { kind: 'admins' }, title: '  ' })).toEqual(['error:emitter_config']);
    expect(n({ title: 'Hi' })).toEqual(['error:emitter_config']);
    expect(n({ to: { kind: 'column', value: 'owner' }, title: 'Hi' }, bound)).toEqual([]);
    expect(n({ to: { kind: 'column', value: 'name' }, title: 'Hi' }, bound)).toEqual(['error:emitter_config']);
    expect(n({ to: { kind: 'column', value: 'owner' }, title: 'Hi' })).toEqual(['error:emitter_config']);
  });

  test('create_row / update_row: table, mapping columns, rowRef', () => {
    const cols = [
      { key: 'name', type: 'text', isSystem: false, deletedAt: null },
      { key: 'stage', type: 'status', isSystem: false, deletedAt: null },
      { key: 'created_at', type: 'created_at', isSystem: true, deletedAt: null },
    ] as unknown as ColumnDTO[];
    const env: ValidateEnv = { ...baseEnv, tables: new Map([['vendors', cols]]) };
    const r = (target: 'create_row' | 'update_row', config: Record<string, unknown>) => codes(graph({ emitters: [em({ target, config })] }), env);
    expect(r('create_row', { table: 'vendors', mapping: { name: '$.payload.x' } })).toEqual([]);
    expect(r('update_row', { table: 'vendors', rowRef: '$.row.id', mapping: { name: 'x' } })).toEqual([]);
    expect(r('create_row', { mapping: {} })).toEqual(['error:emitter_config']);
    expect(r('create_row', { table: 'ghosts', mapping: {} })).toEqual(['error:emitter_unknown_table']);
    expect(r('create_row', { table: 'vendors', mapping: { nope: 1 } })).toEqual(['error:emitter_unknown_column']);
    expect(r('create_row', { table: 'vendors', mapping: { stage: 'x', created_at: 'y' } })).toEqual(['error:emitter_column_not_writable', 'error:emitter_column_not_writable']);
    const withCode = [...cols, { key: 'code', type: 'code_sequence', isSystem: false, deletedAt: null }] as unknown as ColumnDTO[];
    const codeEnv: ValidateEnv = { ...baseEnv, tables: new Map([['vendors', withCode]]) };
    expect(codes(graph({ emitters: [em({ target: 'create_row', config: { table: 'vendors', mapping: { code: 'x' } } })] }), codeEnv)).toEqual(['error:emitter_column_not_writable']);
    expect(r('update_row', { table: 'vendors', mapping: { name: 'x' } })).toEqual(['error:emitter_config']);
    expect(r('create_row', { table: 'vendors', mapping: 'x' })).toEqual(['error:emitter_config']);
  });

  test('mapping_type: a transition mapping and an emitter payload are type-checked', () => {
    const cols = [
      { id: 'c1', tableId: 't', key: 'name', label: 'Name', type: 'text', required: true, unique: false, options: {}, rules: {}, isSystem: false, hidden: false, position: 1, defaultValue: null, width: null, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: 'ready' },
    ] as unknown as ColumnDTO[];
    const env = { ...baseEnv, tableColumns: cols };
    const input: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: ['number', 'null'], 'x-wb-type': 'number' }, note: text } } as TypeSchema;
    const bad = graph({ transitions: [tr('go', 'start', 'done', { inputSchema: input, mappings: { amount: { column: 'name' } } })] });
    expect(run(bad, env)).toEqual([expect.objectContaining({ level: 'error', code: 'mapping_type', path: 'transitions.go.mappings' })]);
    const ok = graph({ transitions: [tr('go', 'start', 'done', { inputSchema: input, mappings: { note: { column: 'name' } } })] });
    expect(run(ok, env)).toEqual([]);
    const unknownCol = graph({ transitions: [tr('go', 'start', 'done', { inputSchema: input, mappings: { note: { column: 'nope' } } })] });
    expect(codes(unknownCol, env)).toEqual(['error:unknown_column']);
    const emitBad = graph({ emitters: [em({ payloadMapping: { total: '$.nonsense.x' } })] });
    expect(run(emitBad, env)).toEqual([expect.objectContaining({ code: 'mapping_type', path: 'emitters.e1.payloadMapping' })]);
    expect(codes(graph({ emitters: [em({ payloadMapping: { total: 4 } })] }), env)).toEqual([]);
  });

  describe('mapping_type of pre-calls and unknown_column of transform targets (Task 11)', () => {
    const obj = (properties: Record<string, TypeSchema>, required: string[] = []): TypeSchema => ({ type: 'object', 'x-wb-type': 'object', properties, required });
    const col = (key: string, type: string, over: Record<string, unknown> = {}) =>
      ({ id: `c_${key}`, tableId: 't', key, label: key, type, required: false, unique: false, options: {}, rules: {}, isSystem: false, hidden: false, position: 1, defaultValue: null, width: null, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: 'ready', ...over }) as unknown as ColumnDTO;
    const cols = [col('vendor', 'text', { required: true }), col('amount', 'number', { required: true }), col('stage', 'status'), col('created_at', 'created_at', { isSystem: true })];
    const ops: ValidateEnv['operations'] = new Map([
      ['erp.credit', { readOnly: true, inputSchema: obj({ vendor: text, limit: num }, ['vendor']), outputSchema: obj({ limit: num, ok: { type: 'boolean', 'x-wb-type': 'boolean' } }) }],
      ['erp.plain', { readOnly: true, inputSchema: null, outputSchema: null }],
    ]);
    const env: ValidateEnv = { ...baseEnv, operations: ops, tableColumns: cols };
    const withCall = (over: Record<string, unknown>, operation = 'erp.credit', tover: Partial<TransitionDTO> = {}) =>
      graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc(operation, { inputs: { vendor: '{{row.vendor}}' }, ...over })], ...tover })] });

    test('inputs: a value the operation input schema cannot take, a missing required input, and the passing cases', () => {
      expect(run(withCall({}), env)).toEqual([]);
      expect(run(withCall({ inputs: { vendor: '{{row.amount}}' } }), env)).toEqual([expect.objectContaining({ level: 'error', code: 'mapping_type', path: 'transitions.go.preCalls.p1.inputs' })]);
      expect(run(withCall({ inputs: {} }), env)).toEqual([expect.objectContaining({ code: 'mapping_type', path: 'transitions.go.preCalls.p1.inputs' })]);
      // a path the root does not declare is reported by the mapping itself
      expect(codes(withCall({ inputs: { vendor: '{{row.nope}}' } }), env)).toEqual(['error:mapping_type']);
      expect(codes(withCall({ inputs: { vendor: '{{calls.other.name}}' } }), env)).toEqual(['error:mapping_type']); // pre-calls render over {row, input, run, actor}: `calls` is not there
      // literals and text templates are text
      expect(codes(withCall({ inputs: { vendor: 'ACME-{{row.vendor}}' } }), env)).toEqual([]);
      expect(codes(withCall({ inputs: { vendor: 5 } }), env)).toEqual(['error:mapping_type']);
    });

    test('inputs: nullability-only issues are warnings; a literal "$." string is not read as a path', () => {
      // a nullable column into a required input: "may be empty" is a warning, not a publish error
      const nullableEnv: ValidateEnv = { ...env, tableColumns: [col('vendor', 'text'), col('amount', 'number')] };
      const nullable = run(withCall({ inputs: { vendor: '{{row.vendor}}' } }), nullableEnv);
      expect(nullable.filter((p) => p.level === 'error')).toEqual([]);
      // stage 4 renders with renderInputs: "$.row.nope" is text there, so it neither errors as an unknown path nor as a mismatch
      expect(codes(withCall({ inputs: { vendor: '$.row.nope' } }), env)).toEqual([]);
      expect(codes(withCall({ inputs: { vendor: '$.row.amount' } }), env)).toEqual([]);
    });

    test('pass: array-index segments, a leading $. and an empty var are accepted', () => {
      const arrEnv: ValidateEnv = { ...env, operations: new Map([['erp.credit', { readOnly: true, inputSchema: obj({ vendor: text }, ['vendor']), outputSchema: obj({ items: { type: 'array', 'x-wb-type': 'list', items: obj({ qty: num }) } }) }]]) };
      expect(codes(withCall({ pass: { '>': [{ var: 'body.items.0.qty' }, 0] } }), arrEnv)).toEqual([]);
      expect(codes(withCall({ pass: { '>': [{ var: '$.body.items.0.qty' }, 0] } }), arrEnv)).toEqual([]);
      expect(codes(withCall({ pass: { '!!': [{ var: '' }] } }), arrEnv)).toEqual([]);
      expect(codes(withCall({ pass: { '>': [{ var: 'body.items.0.nope' }, 0] } }), arrEnv)).toEqual(['error:mapping_type']);
    });

    test('map and pass are checked against the output schema', () => {
      expect(codes(withCall({ map: { limit: '$.body.limit' } }), env)).toEqual([]);
      expect(codes(withCall({ map: { limit: '$.status' } }), env)).toEqual([]);
      expect(run(withCall({ map: { limit: '$.body.nope' } }), env)).toEqual([expect.objectContaining({ code: 'mapping_type', path: 'transitions.go.preCalls.p1.map' })]);
      expect(codes(withCall({ pass: { '>=': [{ var: 'body.limit' }, 1] } }), env)).toEqual([]);
      expect(codes(withCall({ pass: { and: [{ var: 'ok' }, { '<': [{ var: 'status' }, 300] }] } }), env)).toEqual([]);
      expect(run(withCall({ pass: { '==': [{ var: 'body.nope' }, 1] } }), env)).toEqual([expect.objectContaining({ code: 'mapping_type', path: 'transitions.go.preCalls.p1.pass' })]);
      // pass reads {ok, status, body} only
      expect(run(withCall({ pass: { '==': [{ var: 'row.vendor' }, 'x'] } }), env)).toEqual([expect.objectContaining({ code: 'mapping_type', path: 'transitions.go.preCalls.p1.pass' })]);
    });

    test('an operation without declared schemas is not typed (skipped)', () => {
      expect(codes(withCall({ inputs: { anything: '{{row.amount}}' }, map: { x: '$.body.whatever' }, pass: { var: 'body.deep.path' } }, 'erp.plain'), env)).toEqual([]);
      // the schemas of the base fixture are `{}`: not declared either
      expect(codes(graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc('erp.credit', { map: { x: '$.body.y' } })] })] }))).toEqual([]);
    });

    test('an input schema of the transition types {{input.x}}', () => {
      const inputSchema = obj({ vendor: text, qty: num });
      expect(codes(withCall({ inputs: { vendor: '{{input.vendor}}' } }, 'erp.credit', { inputSchema }), env)).toEqual([]);
      expect(codes(withCall({ inputs: { vendor: '{{input.qty}}' } }, 'erp.credit', { inputSchema }), env)).toEqual(['error:mapping_type']);
    });

    test('a transform column target must be a writable column of the bound table', () => {
      const fn = { functionId: 'f', versionId: null, bindings: [] };
      const t = (map: Record<string, { column: string } | { run: string }>) => graph({ transitions: [tr('go', 'start', 'done', { transforms: [{ key: 'x', function: fn, map }] })] });
      expect(codes(t({ score: { column: 'amount' }, note: { run: 'a.b' } }), env)).toEqual([]);
      expect(run(t({ score: { column: 'stage' } }), env)).toEqual([expect.objectContaining({ level: 'error', code: 'unknown_column', path: 'transitions.go.transforms.x.map.score' })]);
      expect(codes(t({ score: { column: 'created_at' } }), env)).toEqual(['error:unknown_column']);
      expect(codes(t({ score: { column: 'nope' } }), env)).toEqual(['error:unknown_column']);
      // standalone: no table to write to
      expect(codes(t({ score: { column: 'amount' } }), { ...baseEnv, tableColumns: null })).toEqual(['error:unknown_column']);
      expect(codes(t({ note: { run: 'a.b' } }), { ...baseEnv, tableColumns: null })).toEqual([]);
    });
  });

  test('status column sync: a removed state still held by rows is an error', () => {
    const p = run(graph(), { ...baseEnv, heldStateKeys: new Map([['review', 3]]) });
    expect(p).toEqual([expect.objectContaining({ level: 'error', code: 'status_state_in_use', path: 'states.review', message: expect.stringContaining('3 rows') })]);
    expect(codes(graph(), { ...baseEnv, heldStateKeys: new Map([['start', 3]]) })).toEqual([]); // still a state of the draft
  });

  test('status_options_drift: a published version whose bound column options differ from its states', () => {
    const col = (values: string[]) =>
      [{ id: 'sc', tableId: 't', key: 'status', label: 'S', type: 'status', options: { choices: values.map((v) => ({ value: v, label: v })) } }] as unknown as ColumnDTO[];
    const binding = { id: 'b', tableId: 't', workflowId: 'w1', statusColumnId: 'sc', startPolicy: 'manual', startCondition: null, restartPolicy: 'never' } as GraphSnapshot['binding'];
    const published = { status: 'published' as const };
    expect(codes(graph({ binding, version: published }), { ...baseEnv, tableColumns: col(['start']) })).toEqual(['warning:status_options_drift']);
    expect(codes(graph({ binding, version: published }), { ...baseEnv, tableColumns: col(['done', 'start']) })).toEqual([]);
    const archived = { status: 'archived' as const };
    expect(codes(graph({ binding, version: archived }), { ...baseEnv, tableColumns: col(['start']) })).toEqual([]); // archived: not checked
    // a draft is compared with the published version of its workflow (none: nothing to compare)
    expect(codes(graph({ binding }), { ...baseEnv, tableColumns: col(['start']) })).toEqual([]);
    expect(codes(graph({ binding }), { ...baseEnv, tableColumns: col(['start']), publishedStateKeys: ['start', 'done'] })).toEqual(['warning:status_options_drift']);
    expect(codes(graph({ binding }), { ...baseEnv, tableColumns: col(['done', 'start']), publishedStateKeys: ['start', 'done'] })).toEqual([]);
  });

  test('validate: checkStatusSync says nothing for a retired version', () => {
    const col = [{ id: 'sc', tableId: 't', key: 'status', label: 'S', type: 'status', options: { choices: [{ value: 'start', label: 'start' }] } }] as unknown as ColumnDTO[];
    const binding = { id: 'b', tableId: 't', workflowId: 'w1', statusColumnId: 'sc', startPolicy: 'manual', startCondition: null, restartPolicy: 'never' } as GraphSnapshot['binding'];
    const env = { ...baseEnv, tableColumns: col, publishedStateKeys: ['start', 'done'] };
    // a published version with the same drifting options warns; a retired one, like an archived one, is not compared with the column
    expect(codes(graph({ binding, version: { status: 'published' } }), env)).toEqual(['warning:status_options_drift']);
    expect(codes(graph({ binding, version: { status: 'archived' } }), env)).toEqual([]);
    expect(codes(graph({ binding, version: { status: 'retired' } }), env)).toEqual([]);
    // a held state of a retired graph is still reported (that check does not depend on the status)
    expect(codes(graph({ version: { status: 'retired' } }), { ...baseEnv, heldStateKeys: new Map([['review', 1]]) })).toEqual(['error:status_state_in_use']);
  });

  test('read_as_tables: a read_as workflow transition lists the tables its bindings read (warning)', () => {
    const fn = (bindings: unknown[]) => ({ functionId: 'f', versionId: null, bindings }) as never;
    const t = tr('go', 'start', 'done', {
      readAs: 'workflow',
      checks: [{ key: 'c', label: 'C', function: fn([{ name: 'v', kind: 'lookup', table: 'vendors' }, { name: 'r', kind: 'run' }]), message: 'm', severity: 'block' }],
      transforms: [{ key: 't', function: fn([{ name: 'q', kind: 'query', table: 'items' }, { name: 's', kind: 'schema', tables: ['vendors', 'orders'] }]), map: {} }],
    });
    const p = run(graph({ transitions: [t] }));
    expect(p).toEqual([expect.objectContaining({ level: 'warning', code: 'read_as_tables', path: 'transitions.go', message: expect.stringMatching(/items.*orders.*vendors/) })]);
    expect(codes(graph({ transitions: [{ ...t, readAs: 'actor' }] }))).toEqual([]);
  });

  test('warnings never block: a report with only warnings is ok', () => {
    const p = run(graph({ states: [...base, st('orphan', 'normal')] }));
    expect(p.length).toBeGreaterThan(0);
    expect(p.every((x) => x.level === 'warning')).toBe(true);
  });

  test('an error state is terminal like a final one: no exits, no dead_end, and it satisfies no_final', () => {
    const err = st('failed', 'error');
    expect(codes(graph({ states: [...base, err], transitions: [tr('go', 'start', 'done'), tr('fail', 'start', 'failed')] }))).toEqual([]); // no dead_end
    expect(codes(graph({ states: [...base, err], transitions: [tr('go', 'start', 'done'), tr('fail', 'start', 'failed'), tr('retry', 'failed', 'start')] }))).toContain('error:final_has_exits');
    expect(codes(graph({ states: [st('start', 'initial'), err], transitions: [tr('fail', 'start', 'failed')] }))).not.toContain('error:no_final');
  });

  test('a transition hubScope is checked like the condition: unknown attribute, unknown operator and rule calls are errors', () => {
    const env = { ...baseEnv, tableColumns: [{ id: 'c1', key: 'a', type: 'text', deletedAt: null, isSystem: false }] as unknown as ColumnDTO[] };
    const hub = (hubScope: unknown) => codes(graph({ transitions: [tr('go', 'start', 'done', { hubScope: hubScope as never })] }), env);
    expect(hub({ '==': [{ var: 'row.a' }, { var: 'actor.attributes.region' }] })).toEqual([]);
    expect(hub({ '==': [{ var: 'row.a' }, { var: 'actor.attributes.planet' }] })).toContain('error:unknown_attribute');
    expect(hub({ nope_op: [1] })).toContain('error:unknown_logic_op');
    expect(hub({ rule: ['x'] })).toContain('error:invalid_definition');
  });

  test('a hub scope reads columns that exist, and ones no non-admin role can edit unless the from-state locks them (SP-CB-06)', () => {
    const col = (key: string, over: Partial<ColumnDTO> = {}) => ({ id: `c_${key}`, key, type: 'text', deletedAt: null, isSystem: false, ...over }) as unknown as ColumnDTO;
    const scope = (c: string) => ({ '==': [{ var: `row.${c}` }, { var: 'actor.attributes.region' }] }) as never;
    const g = (c: string) => graph({ transitions: [tr('go', 'start', 'done', { hubScope: scope(c) })] });
    const env = (editable: string[], locked: Record<string, string[]> = {}): ValidateEnv => ({
      ...baseEnv,
      tableColumns: [col('hub'), col('note')],
      hubScopeColumns: { editable: new Set(editable), locked: new Map(Object.entries(locked).map(([k, v]) => [k, new Set(v)])) },
    });
    expect(codes(g('hub'), env([]))).toEqual([]);
    expect(codes(g('hub'), env(['note']))).toEqual([]);
    expect(codes(g('hub'), env(['hub']))).toContain('error:hub_scope_column_editable');
    expect(codes(g('hub'), env(['hub'], { start: ['hub'] }))).toEqual([]);
    expect(codes(g('hub'), env(['hub'], { done: ['hub'] }))).toContain('error:hub_scope_column_editable'); // the lock must be on the state the transition leaves
    const withManage = { ...env(['hub'], { start: ['hub'] }), hubScopeColumns: { editable: new Set(['hub']), manageEditable: new Set(['hub']), locked: new Map([['start', new Set(['hub'])]]) } };
    expect(codes(g('hub'), withManage)).toContain('error:hub_scope_column_editable'); // a manage holder gets past a state lock
    expect(codes(g('ghost'), env([]))).toContain('error:hub_scope_unknown_column');
    expect(codes(g('created_by'), env([]))).toEqual([]); // a base field of the row
    expect(codes(g('hub'), { ...baseEnv, tableColumns: null })).toContain('error:hub_scope_unknown_column'); // no table, no row
  });

  test('a masked value left in a hub scope blocks publish like one in the condition', () => {
    const t = tr('go', 'start', 'done', { hubScope: { '==': [{ var: 'row.a' }, '•••'] } as never });
    expect(run(graph({ transitions: [t] }), { ...baseEnv, tableColumns: [{ id: 'c', key: 'a', type: 'text', deletedAt: null, isSystem: false }] as unknown as ColumnDTO[] })).toEqual(
      expect.arrayContaining([expect.objectContaining({ level: 'error', code: 'masked_value', path: 'transitions.go.hubScope.==.1' })]),
    );
  });

  test('a transition access condition keeps the old operator allowlist (evalScope runs json-logic-js), other rules the forms one', () => {
    for (const op of ['days_between', 'param', 'rule', 'ceil']) {
      expect(codes(graph({ transitions: [tr('go', 'start', 'done', { condition: { [op]: [1] } })] }))).toContain('error:unknown_logic_op');
    }
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { condition: { '==': [{ var: 'row.a' }, 1] } })] }))).toEqual([]);
    // a check runs on evalLogic: the superset and rule calls are allowed (Track R), an unknown operator is not
    const check = (rule: unknown) => codes(graph({ transitions: [tr('go', 'start', 'done', { checks: [{ key: 'c', label: 'C', rule: rule as never, message: 'm', severity: 'block' }] })] }));
    expect(check({ ceil: [1] })).toEqual([]);
    expect(check({ nope_op: ['x'] })).toContain('error:unknown_logic_op');
  });

  test('rules are checked in commit-effect conditions, binding start conditions and version start checks', () => {
    const rule = { regex: [1] };
    const t = tr('go', 'start', 'done', { commitEffects: [{ key: 'fx', kind: 'create_row', table: 'tbl', condition: rule }] });
    const effects = { tables: new Map([['tbl', { id: 'tbl', key: 'tbl', archived: false, columns: [] }]]), bound: new Map() };
    expect(run(graph({ transitions: [t] }), { ...baseEnv, effects })).toEqual([expect.objectContaining({ code: 'unknown_logic_op', path: 'transitions.go.commitEffects.fx' })]);
    const attr = { '==': [{ var: 'actor.attributes.planet' }, 1] };
    const binding = { id: 'b', tableId: 't', workflowId: 'w1', statusColumnId: 'sc', startPolicy: 'manual', startCondition: attr, restartPolicy: 'never' } as GraphSnapshot['binding'];
    expect(run(graph({ binding }))).toEqual([expect.objectContaining({ code: 'unknown_attribute', path: 'binding.startCondition' })]);
    const sc = [{ key: 'sc1', label: 'S', rule, message: 'm', severity: 'block' as const }];
    expect(run(graph({ version: { startChecks: sc } }))).toEqual([expect.objectContaining({ code: 'unknown_logic_op', path: 'startChecks.sc1' })]);
  });

  test('on_create_input: an on_create binding whose version has a start form or a required input field (an on_create start has no input)', () => {
    const onCreate = { id: 'b', tableId: 't', workflowId: 'w1', statusColumnId: 'sc', startPolicy: 'on_create', startCondition: null, restartPolicy: 'never', startChecks: [], startEffects: [] } as unknown as GraphSnapshot['binding'];
    const manual = { ...onCreate, startPolicy: 'manual' } as GraphSnapshot['binding'];
    const req: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { n: num }, required: ['n'] };
    const optional: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { n: num } };
    const code = (g: GraphSnapshot): string[] => run(g).filter((p) => p.code === 'on_create_input').map((p) => p.code);
    expect(code(graph({ binding: onCreate, version: { startFormId: 'f1' } }))).toEqual(['on_create_input']);
    expect(code(graph({ binding: onCreate, version: { inputSchema: req } }))).toEqual(['on_create_input']);
    expect(code(graph({ binding: onCreate, version: { inputSchema: optional } }))).toEqual([]);
    expect(code(graph({ binding: onCreate }))).toEqual([]);
    expect(code(graph({ binding: manual, version: { inputSchema: req, startFormId: 'f1' } }))).toEqual([]);
  });
  test('start checks: start_check_calls on the version and the binding, start_checks_bound for a bound workflow (checks and effects)', () => {
    const reads = [{ key: 'c', label: 'C', rule: { '==': [{ var: 'calls.x' }, 1] }, message: 'm', severity: 'block' as const }];
    const fnCalls = [{ key: 'f', label: 'F', function: { functionId: 'fn', versionId: null, bindings: [{ kind: 'calls', key: 'x' }] }, message: 'm', severity: 'block' as const }];
    expect(codes(graph({ version: { startChecks: reads } }))).toEqual(['error:start_check_calls']);
    expect(codes(graph({ version: { startChecks: fnCalls as never } }))).toEqual(['error:start_check_calls']);
    const binding = { id: 'b', tableId: 't', workflowId: 'w1', statusColumnId: 'sc', startPolicy: 'manual', startCondition: null, restartPolicy: 'never', startChecks: reads } as GraphSnapshot['binding'];
    expect(run(graph({ binding }))).toEqual([expect.objectContaining({ code: 'start_check_calls', path: 'binding.startChecks.c' })]);
    const ok = [{ key: 'ok', label: 'O', rule: { '>': [{ var: 'input.n' }, 0] }, message: 'm', severity: 'block' as const }];
    const bound = { ...binding, startChecks: [] } as GraphSnapshot['binding'];
    expect(run(graph({ binding: bound, version: { startChecks: ok } }))).toEqual([expect.objectContaining({ code: 'start_checks_bound', path: 'startChecks' })]);
    expect(run(graph({ binding: bound, version: { startEffects: [{ key: 'e', kind: 'create_row', table: 'x' }] } })).map((p) => p.code)).toContain('start_effects_bound');
    // binding checks get the same shape and operator checks as version checks
    const bad = { ...binding, startChecks: [{ key: 'b', label: 'B', rule: { nope: [1] }, message: 'm', severity: 'block' as const }] } as GraphSnapshot['binding'];
    expect(run(graph({ binding: bad }))).toEqual([expect.objectContaining({ code: 'unknown_logic_op', path: 'binding.startChecks.b' })]);
    expect(run(graph({ version: { startChecks: ok } }))).toEqual([]);
  });

  test('timer roles are checked, an unknown pre-call pass rule reports under .pass, and a from-anywhere transition suppresses dead_end', () => {
    const g = { ...graph(), timers: [{ key: 'tm', roles: ['ghost'] }] } as unknown as GraphSnapshot;
    expect(run(g)).toEqual([expect.objectContaining({ code: 'unknown_role', path: 'timers.tm.roles' })]);
    const p = run(graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc('erp.credit', { pass: { regex: [1] } })] })] }));
    expect(p).toEqual([expect.objectContaining({ code: 'unknown_logic_op', path: 'transitions.go.preCalls.p1.pass' })]);
    expect(codes(graph({ states: [...base, st('mid', 'normal')], transitions: [tr('go', 'start', 'done'), tr('any', '', 'mid')] }))).toEqual([]);
  });

  test('toReport: ok with only warnings, not ok with an error', () => {
    const w: Problem = { level: 'warning', code: 'unreachable', message: 'w' };
    const e: Problem = { level: 'error', code: 'no_initial', message: 'e' };
    expect(toReport([w]).ok).toBe(true);
    expect(toReport([w, e]).ok).toBe(false);
    expect(toReport([]).ok).toBe(true);
  });
});

describe('[rules] rule calls validate', () => {
  const call = { rule: ['plan_matches_asset', { year: 2023, plan: 'PLAN-21' }] };
  test('[rules] a check, a condition, a pass rule and an emitter condition with a rule call raise no unknown_logic_op', () => {
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { checks: [{ key: 'c', label: 'C', rule: call, message: 'm', severity: 'block' }] })] }))).not.toContain('error:unknown_logic_op');
    // a transition `condition` is an access condition: it refuses rule calls (see the access-conditions test below)
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { preCalls: [pc('erp.credit', { pass: call })] })] }))).not.toContain('error:unknown_logic_op');
    expect(codes(graph({ emitters: [em({ condition: call })] }))).not.toContain('error:unknown_logic_op');
  });
  test('[rules] an unknown operator beside a rule call still fails', () => {
    const bad = { and: [call, { regex: [1] }] };
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { checks: [{ key: 'c', label: 'C', rule: bad, message: 'm', severity: 'block' }] })] }))).toContain('error:unknown_logic_op');
  });
});

describe('[rules] validateGraph: rule transforms, effect expressions and access conditions', () => {
  const rtx = (over: Record<string, unknown> = {}) => ({ key: 'refund', rule: 'deposit_refund', inputs: { days: { input: 'days' }, big: { expr: { '>': [{ var: 'row.amount' }, 5] } } }, map: { allowed: { run: 'refund.allowed' } }, ...over });
  const withTransform = (x: unknown) => graph({ transitions: [tr('go', 'start', 'done', { transforms: [x] as never })] });

  test('[rules] a rule transform with clean inputs adds no problem', () => {
    expect(run(withTransform(rtx()))).toEqual([]);
  });

  test('[rules] a {link} input is refused, an {expr} input is checked like any rule', () => {
    expect(run(withTransform(rtx({ inputs: { days: { link: 'l', column: 'c' } } })))).toEqual([expect.objectContaining({ code: 'rule_input_unsupported', path: 'transitions.go.transforms.refund.inputs.days' })]);
    const bad = run(withTransform(rtx({ inputs: { days: { expr: { nope_op: [1] } }, r: { expr: { '==': [{ var: 'actor.attributes.dept' }, 1] } } } })));
    expect(bad.map((p) => p.code).sort()).toEqual(['unknown_attribute', 'unknown_logic_op']);
  });

  test('[rules] a {previous} input is refused: only a table row check reads the previous value of a row', () => {
    expect(run(withTransform(rtx({ inputs: { days: { previous: 'c' } } })))).toEqual([expect.objectContaining({ code: 'rule_input_unsupported', path: 'transitions.go.transforms.refund.inputs.days' })]);
  });

  test('[rules] the superset operators and a rule call are known operators in conditions and values', () => {
    const e = { key: 'x', kind: 'create_row', table: 't', condition: { rule: ['r', { a: 1 }] }, values: { v: { expr: { '-': [0, { var: 'transforms.refund.amount' }] } } } };
    expect(codes(graph({ transitions: [tr('go', 'start', 'done', { commitEffects: [e] as never })] })).filter((c) => c.includes('unknown_logic_op'))).toEqual([]);
  });

  test('[rules] an effect {expr} value is checked for operators and attributes', () => {
    const e = { key: 'x', kind: 'create_row', table: 't', values: { v: { expr: { nope_op: [1] } }, w: { expr: { var: 'actor.attributes.dept' } } } };
    const problems = run(graph({ transitions: [tr('go', 'start', 'done', { commitEffects: [e] as never })] }));
    expect(problems.filter((p) => p.code === 'unknown_logic_op' || p.code === 'unknown_attribute').map((p) => p.path)).toEqual(
      expect.arrayContaining(['transitions.go.commitEffects.x.values.v', 'transitions.go.commitEffects.x.values.w']),
    );
  });

  test('[engine] a for_each inner condition and value, and a fired input (top level and inner), are checked for operators', () => {
    const bad = { nope_op: [1] };
    const effects = [
      { key: 'fire', kind: 'fire_transition', table: 't', input: { x: { expr: bad } } },
      { key: 'each', kind: 'for_each', table: '', over: 'transforms.plan.items', effect: { key: 'add', kind: 'create_row', table: 't', condition: bad, values: { v: { expr: bad } } } },
      { key: 'each2', kind: 'for_each', table: '', over: 'transforms.plan.items', effect: { key: 'go', kind: 'fire_transition', table: 't', input: { y: { expr: bad } } } },
    ];
    const problems = run(graph({ transitions: [tr('go', 'start', 'done', { commitEffects: effects as never })] }));
    expect(problems.filter((p) => p.code === 'unknown_logic_op').map((p) => p.path)).toEqual(
      expect.arrayContaining([
        'transitions.go.commitEffects.fire.input.x',
        'transitions.go.commitEffects.each.effect.condition',
        'transitions.go.commitEffects.each.effect.values.v',
        'transitions.go.commitEffects.each2.effect.input.y',
      ]),
    );
  });

  test('[rules] a transition access condition that calls a rule is invalid_definition', () => {
    const g = graph({ transitions: [tr('go', 'start', 'done', { condition: { rule: ['r', {}] } as never })] });
    expect(run(g)).toEqual(expect.arrayContaining([expect.objectContaining({ level: 'error', code: 'invalid_definition', message: 'Access conditions cannot call rules', path: 'transitions.go.condition' })]));
  });

  test('[rules] the database-aware rule problems are appended to the report', () => {
    const p: Problem = { level: 'error', code: 'missing_input', message: 'm', path: 'transitions.go.transforms.refund' };
    expect(run(graph(), { ...baseEnv, ruleProblems: [p] })).toEqual([p]);
  });
});

describe('[workflows] failure policy validation (onPrecheckFailure, emitter onFailure)', () => {
  const mid = st('mid', 'normal');
  const withPolicy = (policy: TransitionDTO['onPrecheckFailure'], over: Partial<TransitionDTO> = {}): GraphSnapshot =>
    graph({ states: [...base, mid], transitions: [tr('go', 'start', 'done', { onPrecheckFailure: policy, ...over }), tr('recover', 'start', 'done'), tr('elsewhere', 'mid', 'done'), tr('anywhere', '', 'done')] });
  const policyProblems = (g: GraphSnapshot) => run(g).filter((p) => p.path?.includes('onPrecheckFailure') || p.path?.includes('onFailure'));

  test('a clean policy has no problems', () => expect(policyProblems(withPolicy({ notify: ['admin'], fireTransition: 'recover' }))).toEqual([]));

  test('notify names roles that must exist', () => {
    expect(policyProblems(withPolicy({ notify: ['admin', 'ghost'] }))).toEqual([expect.objectContaining({ level: 'error', code: 'unknown_role', path: 'transitions.go.onPrecheckFailure.notify' })]);
  });

  test('fireTransition must name a transition of this version, and not the failing one', () => {
    expect(policyProblems(withPolicy({ fireTransition: 'nope' }))).toEqual([expect.objectContaining({ level: 'error', code: 'unknown_fallback_transition', path: 'transitions.go.onPrecheckFailure.fireTransition' })]);
    expect(policyProblems(withPolicy({ fireTransition: 'go' }))).toEqual([expect.objectContaining({ level: 'error', code: 'fallback_self', path: 'transitions.go.onPrecheckFailure.fireTransition' })]);
  });

  test('a fallback leaving another state warns; from anywhere is fine, and so is any fallback of a from-anywhere transition', () => {
    expect(policyProblems(withPolicy({ fireTransition: 'elsewhere' }))).toEqual([expect.objectContaining({ level: 'warning', code: 'fallback_not_available' })]);
    expect(policyProblems(withPolicy({ fireTransition: 'anywhere' }))).toEqual([]);
    expect(policyProblems(withPolicy({ fireTransition: 'elsewhere' }, { fromStateKey: '' }))).toEqual([]);
  });

  test('a role listed twice warns', () => {
    expect(policyProblems(withPolicy({ notify: ['admin', 'admin'] }))).toEqual([expect.objectContaining({ level: 'warning', code: 'fallback_duplicate_notify' })]);
  });

  test('an emitter onFailure gets the same role and target checks; a disabled emitter only warns', () => {
    const e = (onFailure: EmitterDTO['onFailure'], over: Partial<EmitterDTO> = {}) => graph({ transitions: [tr('go', 'start', 'done')], emitters: [em({ onFailure, ...over })] });
    expect(policyProblems(e({ notify: ['admin'], fireTransition: 'go' }))).toEqual([]);
    expect(policyProblems(e({ notify: ['ghost'] }))).toEqual([expect.objectContaining({ level: 'error', code: 'unknown_role', path: 'emitters.e1.onFailure.notify' })]);
    expect(policyProblems(e({ fireTransition: 'nope' }))).toEqual([expect.objectContaining({ level: 'error', code: 'unknown_fallback_transition', path: 'emitters.e1.onFailure.fireTransition' })]);
    expect(policyProblems(e({ fireTransition: 'nope' }, { enabled: false }))).toEqual([expect.objectContaining({ level: 'warning', code: 'unknown_fallback_transition' })]);
  });
});

describe('[workflows] assignee rule validation (SP3-00 R9-0)', () => {
  const onEmpty = { kind: 'unassigned' as const };
  const withRule = (rule: StateDTO['assigneeRule'], kind: StateDTO['kind'] = 'normal'): GraphSnapshot =>
    graph({ states: [st('start', 'initial'), st('mid', kind, { assigneeRule: rule }), st('done', 'final')], transitions: [tr('go', 'start', 'mid'), tr('fin', 'mid', 'done')] });
  const ruleProblems = (g: GraphSnapshot, env: ValidateEnv = baseEnv) => run(g, env).filter((p) => p.path?.includes('assigneeRule'));
  const bound: ValidateEnv = { ...baseEnv, tableColumns: [{ key: 'owner', type: 'member', deletedAt: null }, { key: 'name', type: 'text', deletedAt: null }, { key: 'old', type: 'member', deletedAt: 'x' }] as unknown as ColumnDTO[] };

  test('a clean role rule and a clean column rule have no problems', () => {
    expect(ruleProblems(withRule({ kind: 'role', roleKey: 'admin', onEmpty }))).toEqual([]);
    expect(ruleProblems(withRule({ kind: 'column', columnKey: 'owner', onEmpty: { kind: 'role', roleKey: 'admin' } }), bound)).toEqual([]);
  });
  test('a role of the rule or of onEmpty must exist', () => {
    expect(ruleProblems(withRule({ kind: 'role', roleKey: 'ghost', onEmpty }))).toEqual([expect.objectContaining({ level: 'error', code: 'unknown_role', path: 'states.mid.assigneeRule.roleKey' })]);
    expect(ruleProblems(withRule({ kind: 'role', roleKey: 'admin', onEmpty: { kind: 'role', roleKey: 'ghost' } }))).toEqual([expect.objectContaining({ code: 'unknown_role', path: 'states.mid.assigneeRule.onEmpty.roleKey' })]);
  });
  test('a column rule needs a bound table and a live member column', () => {
    const rule = { kind: 'column' as const, columnKey: 'owner', onEmpty };
    expect(ruleProblems(withRule(rule))).toEqual([expect.objectContaining({ code: 'invalid_definition', path: 'states.mid.assigneeRule.kind' })]);
    for (const columnKey of ['name', 'old', 'nope']) {
      expect(ruleProblems(withRule({ ...rule, columnKey }), bound)).toEqual([expect.objectContaining({ code: 'invalid_definition', path: 'states.mid.assigneeRule.columnKey' })]);
    }
  });
  test('round_robin is refused until R9-2', () => {
    expect(ruleProblems(withRule({ kind: 'round_robin', roleKey: 'admin', onEmpty }))).toEqual([expect.objectContaining({ level: 'error', code: 'invalid_definition', path: 'states.mid.assigneeRule.kind' })]);
  });
  test('a final or error state cannot have a rule', () => {
    expect(ruleProblems(withRule({ kind: 'role', roleKey: 'admin', onEmpty }, 'error'))).toEqual([expect.objectContaining({ code: 'invalid_definition', path: 'states.mid.assigneeRule' })]);
  });
});

describe('[security] [access] validateGraph: a notify template over a state-locked column', () => {
  const n = (config: Record<string, unknown>, env: ValidateEnv) => codes(graph({ emitters: [em({ target: 'notify', config })] }), env);
  const cols = [{ key: 'price', type: 'text', deletedAt: null }] as unknown as ColumnDTO[];
  const ok = { to: { kind: 'admins' }, title: 'Price {{row.price}}' };

  it('is refused (in-app and email) when a state of this workflow hides the column, and when another workflow on the table does', () => {
    const own = { ...baseEnv, tableColumns: cols, hiddenByState: new Map([['review', new Set(['price'])]]) };
    const other = { ...baseEnv, tableColumns: cols, hiddenByState: new Map(), hiddenElsewhere: new Map([['x', new Set(['price'])]]) };
    for (const env of [own, other]) {
      expect(n(ok, env)).toEqual(['error:emitter_config']);
      expect(n({ ...ok, channel: 'email' }, env)).toEqual(['error:emitter_config']);
    }
  });
  it('refuses the containers that carry the whole row (bare row, payload, $, run, run.context[.row], and a payload field copying one), and says WHY', () => {
    const env = { ...baseEnv, tableColumns: cols, hiddenByState: new Map([['review', new Set(['price'])]]) };
    const withMap = (title: string, payloadMapping: Record<string, unknown> = {}) => run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title }, payloadMapping })] }), env);
    for (const t of ['{{row}}', '{{payload}}', '{{$}}', '{{run}}', '{{run.context}}', '{{run.context.row}}', '{{payload.row}}']) expect(withMap(t).map((p) => p.code)).toEqual(['emitter_config']);
    for (const t of ['{{payload.r}}', '{{payload.r.price}}', '{{payload.o}}']) expect(withMap(t, { r: '$.row', o: { x: '$.row' } }).map((p) => p.code)).toEqual(['emitter_config']);
    expect(withMap('{{row.price}}')[0]!.message).toContain('hidden by a workflow state');
    expect(withMap('{{row}}')[0]!.message).toContain('whole row');
  });
  it('catches the forms no list names, by rendering a canary: nested object, array, a 3-deep nest, interpolated text, and the effects / transforms / calls roots', () => {
    const env = { ...baseEnv, tableColumns: cols, hiddenByState: new Map([['review', new Set(['price'])]]) };
    const go = (title: string, payloadMapping: Record<string, unknown>) => run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title }, payloadMapping })] }), env).map((p) => p.code);
    expect(go('{{payload.o.x}}', { o: { x: '$.row' } })).toEqual(['emitter_config']);
    expect(go('{{payload.o.x.price}}', { o: { x: '$.row' } })).toEqual(['emitter_config']);
    expect(go('{{payload.a.0}}', { a: ['$.row'] })).toEqual(['emitter_config']);
    expect(go('{{payload.a.0.price}}', { a: ['$.row'] })).toEqual(['emitter_config']);
    expect(go('{{payload.d.e.f}}', { d: { e: { f: '$.row' } } })).toEqual(['emitter_config']);
    expect(go('{{payload.s}}', { s: 'data {{row}}' })).toEqual(['emitter_config']);
    expect(go('{{payload.s}}', { s: '{{run.context}} x' })).toEqual(['emitter_config']);
    expect(go('{{payload.s}}', { s: 'price {{row.price}}' })).toEqual(['emitter_config']);
    for (const t of ['{{effects}}', '{{effects.k.values.price}}', '{{transforms.t.out}}', '{{calls.c}}']) expect(go(t, {})).toEqual(['emitter_config']);
  });
  it("judges an UNBOUND row-triggered workflow against the hidden columns of the invoker's table: run.context.row forms refused, run.context.row.<other column> published", () => {
    const env = { ...baseEnv, triggerHidden: new Set(['secret']) };
    const go = (title: string, payloadMapping: Record<string, unknown> = {}) => run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title }, payloadMapping })] }), env).map((p) => p.code);
    for (const t of ['{{run.context.row}}', '{{run.context}}', '{{run.context.row.secret}}']) expect(go(t)).toEqual(['emitter_config']);
    expect(go('{{payload.r.q}}', { r: { q: '$.run.context.row' } })).toEqual(['emitter_config']);
    expect(go('{{payload.context}}')).toEqual(['emitter_config']);
    expect(go('{{run.context.row.code}}')).toEqual([]);
    expect(go('{{run.id}}')).toEqual([]);
    expect(run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title: '{{run.context.row}}' }, payloadMapping: {} })] }), baseEnv).map((p) => p.code)).toEqual([]);
  });
  it('refuses {{run.correlationKey}} (and a copy of it) when the correlation path reads a column the saver cannot read', () => {
    const env = { ...baseEnv, tableColumns: [...cols, { key: 'code', type: 'text', deletedAt: null }] as unknown as ColumnDTO[], hiddenByState: new Map([['review', new Set(['price'])]]), correlationColumn: 'price' };
    const go = (e: typeof env, title: string, payloadMapping: Record<string, unknown> = {}) => run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title }, payloadMapping })] }), e).map((p) => p.code);
    expect(go(env, '{{run.correlationKey}}')).toEqual(['emitter_config']);
    expect(go(env, '{{payload.k}}', { k: '$.run.correlationKey' })).toEqual(['emitter_config']);
    expect(go({ ...env, correlationColumn: 'code' }, '{{run.correlationKey}}')).toEqual([]);
    expect(go(env, '{{run.id}}')).toEqual([]);
  });
  it('an UNBOUND workflow whose invoker table hides the correlation column: {{run.correlationKey}} is refused (triggerHidden, not only unreadable)', () => {
    const env = { ...baseEnv, triggerHidden: new Set(['secret']), correlationColumn: 'secret' };
    const go = (e: typeof env, title: string) => run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title }, payloadMapping: {} })] }), e).map((p) => p.code);
    expect(go(env, '{{run.correlationKey}}')).toEqual(['emitter_config']);
    expect(go({ ...env, correlationColumn: 'code' }, '{{run.correlationKey}}')).toEqual([]);
    expect(canaryRoot(null, new Set(), new Set(['secret']), (k) => `C_${k}`, 'secret').run.correlationKey).toBe('C_secret');
    expect(canaryRoot(null, new Set(), new Set(['secret']), (k) => `C_${k}`, 'code').run.correlationKey).toBeNull();
    expect(canaryRoot(null, new Set(), new Set(['secret']), (k) => `C_${k}`).run.correlationKey).toBeNull();
  });
  it('reads the correlation column from correlation_path: row.<key> and $.row.<key> name it, anything else names none', () => {
    expect(correlationColumnOf('row.code')).toBe('code');
    expect(correlationColumnOf(' $.row.code ')).toBe('code');
    expect(correlationColumnOf('row.code.sub')).toBe('code');
    expect(correlationColumnOf('input.row.code')).toBeUndefined();
    expect(correlationColumnOf('$.input.code')).toBeUndefined();
    expect(correlationColumnOf('row.')).toBeUndefined();
    expect(correlationColumnOf('')).toBeUndefined();
    expect(correlationColumnOf(null)).toBeUndefined();
  });
  it("catches the trigger payload as the run input and an unbound workflow's payload.row (the synthetic root is the engine's own)", () => {
    const bound = { ...baseEnv, tableColumns: cols, hiddenByState: new Map([['review', new Set(['price'])]]) };
    const unbound = { ...baseEnv, triggerHidden: new Set(['secret']) };
    const go = (env: typeof bound | typeof unbound, title: string, payloadMapping: Record<string, unknown> = {}) => run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title }, payloadMapping })] }), env).map((p) => p.code);
    for (const t of ['{{input}}', '{{input.row}}', '{{input.row.price}}']) expect(go(bound, t)).toEqual(['emitter_config']);
    for (const t of ['{{input}}', '{{input.row}}', '{{input.row.secret}}', '{{payload.row.secret}}', '{{payload.row}}']) expect(go(unbound, t)).toEqual(['emitter_config']);
    expect(go(unbound, '{{payload.s}}', { s: '$.input.row' })).toEqual(['emitter_config']);
    expect(go(unbound, '{{input.row.code}} {{input.rowId}}')).toEqual([]);
    expect(go(bound, '{{input.rowId}}')).toEqual([]);
  });
  it('builds the canary root with the engine\'s own buildRoot: every key the runtime root has is present', () => {
    const real = Object.keys(buildRoot({ run: {} as never, actor: {} as never, row: {}, payload: {}, effects: {}, transforms: {}, transition: { key: 'a', name: 'a' }, from: { key: 'a', name: 'a' }, to: { key: 'a', name: 'a' } })).sort();
    const synthetic = Object.keys(canaryRoot(new Set(['a']), new Set(), new Set(), (k) => k));
    expect(synthetic).toEqual(expect.arrayContaining(real.filter((k) => !['transition', 'from', 'payload'].includes(k))));
  });
  it('the canary root carries EVERY part the outbox passes to buildRoot (read from outbox.ts, not from a hand-written list); only the hook keys the notify render never reads may be missing', () => {
    const src = readFileSync(join(__dirname, 'automation', 'outbox.ts'), 'utf8');
    const start = src.indexOf('return buildRoot({');
    const body = src.slice(start, src.indexOf('\n    });', start));
    // the top-level members of the object literal: `key:` / `key,` / `...(cond ? { key: ... } : {})` at the literal's own indent
    const passed = new Set<string>();
    for (const line of body.split('\n')) {
      const m = /^      (?:([A-Za-z]+)\s*[:,]|\.\.\.\(.*?\{\s*([A-Za-z]+)\s*:)/.exec(line);
      if (m) passed.add((m[1] ?? m[2])!);
    }
    expect([...passed].sort()).toEqual(expect.arrayContaining(['run', 'actor', 'row', 'input', 'now', 'to']));
    const synthetic = new Set(Object.keys(canaryRoot(new Set(['a']), new Set(), new Set(), (k) => k)));
    const missing = [...passed].filter((k) => !synthetic.has(k) && !['transition', 'from'].includes(k));
    expect(missing).toEqual([]);
  });
  it('still publishes the safe forms: {{row.code}}, scalar copies, {{run.id}}, {{actor.name}}, literal $.row.price, {{row[price]}}, {{ROW.price}}, a nested scalar', () => {
    const env = { ...baseEnv, tableColumns: [...cols, { key: 'code', type: 'text', deletedAt: null }] as unknown as ColumnDTO[], hiddenByState: new Map([['review', new Set(['price'])]]) };
    const go = (title: string, payloadMapping: Record<string, unknown> = {}) => run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title }, payloadMapping })] }), env).map((p) => p.code);
    for (const t of ['{{row.code}}', '{{run.id}}', '{{actor.name}}', 'a $.row.price b', '{{row[price]}}', '{{ROW.price}}']) expect(go(t)).toEqual([]);
    expect(go('{{payload.c}} {{payload.n.k}}', { c: '$.row.code', n: { k: '$.row.code' } })).toEqual([]);
    expect(go('{{payload.s}}', { s: 'code {{row.code}}' })).toEqual([]);
  });
  it('keeps the safe forms publishable: a column no state hides, literal text, {{row[price]}}, {{ROW.price}}, payload fields that copy a scalar, and containers when nothing is hidden', () => {
    const env = { ...baseEnv, tableColumns: [...cols, { key: 'code', type: 'text', deletedAt: null }] as unknown as ColumnDTO[], hiddenByState: new Map([['review', new Set(['price'])]]) };
    const ok = (title: string, payloadMapping: Record<string, unknown> = {}, e = env) => run(graph({ emitters: [em({ target: 'notify', config: { to: { kind: 'admins' }, title }, payloadMapping })] }), e);
    for (const t of ['{{row.code}}', 'cost is $.row.price', '{{row[price]}}', '{{ROW.price}}']) expect(ok(t)).toEqual([]);
    expect(ok('{{payload.c}}', { c: '$.row.code' })).toEqual([]);
    expect(ok('{{payload.c}}', { c: '$.row.code', r: '$.row' })).toEqual([]);
    expect(ok('{{row}}', {}, { ...baseEnv, tableColumns: cols, hiddenByState: new Map() })).toEqual([]);
  });
  it('is accepted when no state hides the column, and a template that does not name it is accepted', () => {
    expect(n(ok, { ...baseEnv, tableColumns: cols, hiddenByState: new Map() })).toEqual([]);
    expect(n({ ...ok, title: 'Hello' }, { ...baseEnv, tableColumns: cols, hiddenByState: new Map([['review', new Set(['price'])]]) })).toEqual([]);
  });
});

describe('[access] validateGraph: the state-lock read warning', () => {
  const rowCheck = { key: 'margin', label: 'm', message: 'm', severity: 'block' as const, function: { functionId: 'f', versionId: null, bindings: [{ name: 'r', kind: 'row' as const }] } };
  const g = (over: Partial<TransitionDTO> = {}) => graph({ transitions: [tr('go', 'start', 'done', { checks: [rowCheck], ...over })] });
  const hidden = new Map([['start', new Set(['price'])]]);

  it('warns when the from-state hides a column and the transition has no read_as: workflow', () => {
    expect(codes(g(), { ...baseEnv, hiddenByState: hidden })).toContain('warning:state_lock_hides_read');
  });
  it('is silent without the lock map, with read_as: workflow, or when another state is the one that hides', () => {
    expect(codes(g(), baseEnv)).not.toContain('warning:state_lock_hides_read');
    expect(codes(g({ readAs: 'workflow' }), { ...baseEnv, hiddenByState: hidden })).not.toContain('warning:state_lock_hides_read');
    expect(codes(g(), { ...baseEnv, hiddenByState: new Map([['done', new Set(['price'])]]) })).not.toContain('warning:state_lock_hides_read');
  });
  it("warns for a column another workflow on the table hides, and for a start check on the binding that reads the row", () => {
    expect(codes(g(), { ...baseEnv, hiddenByState: new Map(), hiddenElsewhere: new Map([['x', new Set(['price'])]]) })).toContain('warning:state_lock_hides_read');
    const withStart = graph({ binding: { tableId: 't', statusColumnId: 'c', startChecks: [rowCheck] } as unknown as GraphSnapshot['binding'] });
    expect(run(withStart, { ...baseEnv, hiddenByState: hidden }).find((p) => p.code === 'state_lock_hides_read')?.path).toBe('binding.startChecks.margin');
  });
});

describe('[security] [access] validateGraph: a connector write-back that can copy a state-hidden column (ACCESS-LOCK-HIDDEN-WORKFLOW-TRANSFORM-COPY)', () => {
  const cols = [{ key: 'price', type: 'text', deletedAt: null }, { key: 'name', type: 'text', deletedAt: null }] as unknown as ColumnDTO[];
  const env: ValidateEnv = { ...baseEnv, tableColumns: cols, hiddenByState: new Map([['review', new Set(['price'])]]) };
  const copy = (over: Partial<EmitterDTO>, e: ValidateEnv = env) =>
    run(graph({ emitters: [em({ target: 'connector', emitOn: 'transition', stateKey: undefined, transitionKey: 'go', config: { operation: 'erp.create_vendor' }, writeBack: { 'body.id': { run: 'ref' } }, ...over })] }), e).filter((p) => p.code === 'state_lock_writeback_copy');

  it('warns on config.inputs reading the column directly', () => {
    const [p, ...rest] = copy({ config: { operation: 'erp.create_vendor', inputs: { memo: '{{row.price}}' } } });
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ level: 'warning', path: 'emitters.e1.config.inputs' });
    expect(p!.message).toContain('price');
    expect(p!.message).not.toContain('CANARY');
  });
  it('warns when an EMPTY payloadMapping makes the payload the whole row and the inputs read it', () => {
    expect(copy({ config: { operation: 'erp.create_vendor', inputs: { all: '$.payload' } } })).toHaveLength(1);
  });
  it('warns when a payload field copies the row, or the run context, and the inputs read that field', () => {
    expect(copy({ payloadMapping: { r: '$.row' }, config: { operation: 'erp.create_vendor', inputs: { x: '$.payload.r' } } })).toHaveLength(1);
    const trig = { ...env, triggerHidden: new Set(['price']) };
    expect(copy({ payloadMapping: { c: '$.run.context' }, config: { operation: 'erp.create_vendor', inputs: { x: '$.payload.c' } } }, trig)).toHaveLength(1);
  });
  it('names only hidden columns, and a visible one is silent', () => {
    expect(copy({ config: { operation: 'erp.create_vendor', inputs: { memo: '{{row.name}}' } } })).toEqual([]);
  });
  it('is silent when payloadMapping reads the column but config.inputs do not send it', () => {
    expect(copy({ payloadMapping: { memo: '{{row.price}}' }, config: { operation: 'erp.create_vendor', inputs: { fixed: 'x' } } })).toEqual([]);
  });
  it('is silent with no write-back, a disabled emitter, or a non-connector target', () => {
    const inputs = { memo: '{{row.price}}' };
    expect(copy({ writeBack: null, config: { operation: 'erp.create_vendor', inputs } })).toEqual([]);
    expect(copy({ enabled: false, config: { operation: 'erp.create_vendor', inputs } })).toEqual([]);
    expect(copy({ target: 'webhook', config: { url: 'https://example.com', inputs } })).toEqual([]);
  });
  it('counts a column another workflow on the table hides', () => {
    const other: ValidateEnv = { ...baseEnv, tableColumns: cols, hiddenByState: new Map(), hiddenElsewhere: new Map([['x', new Set(['price'])]]) };
    expect(copy({ config: { operation: 'erp.create_vendor', inputs: { memo: '{{row.price}}' } } }, other)).toHaveLength(1);
  });
});

describe('[security] [access] validateGraph: a non-manager saver is refused a connector write-back that copies a state-hidden column (H-2026-12-16-EMITTER-REFUSE)', () => {
  const cols = [{ key: 'price', type: 'text', deletedAt: null }, { key: 'name', type: 'text', deletedAt: null }] as unknown as ColumnDTO[];
  const hidden = { ...baseEnv, tableColumns: cols, hiddenByState: new Map([['review', new Set(['price'])]]) };
  const emitter = (inputs: Record<string, unknown>, over: Partial<EmitterDTO> = {}) =>
    graph({ emitters: [em({ target: 'connector', emitOn: 'transition', stateKey: undefined, transitionKey: 'go', config: { operation: 'erp.create_vendor', inputs }, writeBack: { 'body.id': { run: 'ref' } }, ...over })] });
  const found = (g: GraphSnapshot, e: ValidateEnv) => run(g, e).filter((p) => p.path === 'emitters.e1.config.inputs');

  it('is an error (emitter_config, keys only) for a saver who cannot manage the table, for every shape the warning catches', () => {
    const env = { ...hidden, saverCannotManage: true };
    for (const g of [emitter({ memo: '{{row.price}}' }), emitter({ all: '$.payload' }), emitter({ x: '$.payload.r' }, { payloadMapping: { r: '$.row' } })]) {
      const [p, ...rest] = found(g, env);
      expect(rest).toEqual([]);
      expect(p).toMatchObject({ level: 'error', code: 'emitter_config' });
      expect(p!.message).toContain('price');
    }
  });
  it('stays a warning for a manager (flag false or absent)', () => {
    for (const env of [hidden, { ...hidden, saverCannotManage: false }]) expect(found(emitter({ memo: '{{row.price}}' }), env).map((p) => `${p.level}:${p.code}`)).toEqual(['warning:state_lock_writeback_copy']);
  });
  it('is silent for a non-manager when the inputs send no hidden column, no write-back, disabled, or a non-connector target', () => {
    const env = { ...hidden, saverCannotManage: true };
    expect(found(emitter({ memo: '{{row.name}}' }), env)).toEqual([]);
    expect(found(emitter({ memo: '{{row.price}}' }, { writeBack: null }), env)).toEqual([]);
    expect(found(emitter({ memo: '{{row.price}}' }, { enabled: false }), env)).toEqual([]);
    expect(found(emitter({ memo: '{{row.price}}' }, { target: 'webhook', config: { url: 'https://example.com', inputs: { memo: '{{row.price}}' } } }), env)).toEqual([]);
  });
  it('counts a column another workflow on the table hides', () => {
    const other = { ...baseEnv, tableColumns: cols, hiddenByState: new Map(), hiddenElsewhere: new Map([['x', new Set(['price'])]]), saverCannotManage: true };
    expect(found(emitter({ memo: '{{row.price}}' }), other).map((p) => p.level + ':' + p.code)).toEqual(['error:emitter_config']);
  });
  it('leaves the transform-reads-row finding a warning even for a non-manager', () => {
    const transform = { functionId: 'f', versionId: null, bindings: [{ name: 'r', kind: 'row' }] } as unknown as EmitterDTO['transform'];
    const g = emitter({ memo: '{{row.name}}' }, { transform });
    expect(run(g, { ...hidden, saverCannotManage: true }).filter((p) => p.code === 'state_lock_transform_copy').map((p) => p.level)).toEqual(['warning']);
  });
});

describe('[security] [access] the vendor_onboarding erp emitter shape under the refusal', () => {
  const cols = ['name', 'gstin', 'pan', 'contact', 'erp_id'].map((key) => ({ key, type: 'text', deletedAt: null })) as unknown as ColumnDTO[];
  const erp = graph({ emitters: [em({ target: 'connector', emitOn: 'transition', stateKey: undefined, transitionKey: 'activate', config: { operation: 'mock.erp_create', inputs: { name: '{{row.name}}', gstin: '{{row.gstin}}', pan: '{{row.pan}}', contact: '{{row.contact}}' } }, payloadMapping: {}, retry: { max: 3, backoff: 'exponential', baseSeconds: 2 }, onFailure: { notify: ['city_manager'] }, writeBack: { erp_id: { column: 'erp_id' } } })] });
  const at = (hidden: string[], saverCannotManage: boolean) => run(erp, { ...baseEnv, tableColumns: cols, hiddenByState: new Map(hidden.length > 0 ? [['review', new Set(hidden)]] : []), saverCannotManage }).filter((p) => p.path === 'emitters.e1.config.inputs');

  it('is untouched as seeded (the seed hides no column of vendors in any state), and would be refused for a non-manager only if a state hid one of the four columns it sends', () => {
    expect(at([], true)).toEqual([]);
    expect(at(['erp_id'], true)).toEqual([]);
    expect(at(['pan'], true).map((p) => `${p.level}:${p.code}`)).toEqual(['error:emitter_config']);
    expect(at(['pan'], false).map((p) => `${p.level}:${p.code}`)).toEqual(['warning:state_lock_writeback_copy']);
  });
});

describe('[security] [access] validateGraph: a connector write-back that copies a column hidden on a TRIGGER table (ACCESS-LOCK-HIDDEN-EMITTER-UNBOUND-TRIGGER)', () => {
  const cols = [{ key: 'price', type: 'text', deletedAt: null }] as unknown as ColumnDTO[];
  const emitter = (inputs: Record<string, unknown>, over: Partial<EmitterDTO> = {}) =>
    graph({ emitters: [em({ target: 'connector', emitOn: 'transition', stateKey: undefined, transitionKey: 'go', config: { operation: 'erp.create_vendor', inputs }, writeBack: { 'body.id': { run: 'ref' } }, ...over })] });
  const found = (g: GraphSnapshot, e: ValidateEnv) => run(g, e).filter((p) => p.path === 'emitters.e1.config.inputs').map((p) => `${p.level}:${p.code}`);
  const viaContext = { memo: '{{run.context.row.secret}}' };

  it('an UNBOUND workflow (no bound table, nothing hidden by state): refused when the saver cannot manage the trigger table, a warning when they can', () => {
    const unbound = { ...baseEnv, tableColumns: null, triggerHidden: new Set(['secret']) };
    expect(found(emitter(viaContext), { ...unbound, triggerHiddenUnmanaged: new Set(['secret']) })).toEqual(['error:emitter_config']);
    expect(found(emitter(viaContext), unbound)).toEqual(['warning:state_lock_writeback_copy']);
  });
  it('a BOUND workflow with no lock of its own whose invoker watches another table that hides the column: judged on THAT table', () => {
    const bound = { ...baseEnv, tableColumns: cols, hiddenByState: new Map(), triggerHidden: new Set(['secret']) };
    expect(found(emitter(viaContext), { ...bound, saverCannotManage: true })).toEqual(['warning:state_lock_writeback_copy']); // manages the trigger table: exempt
    expect(found(emitter(viaContext), { ...bound, triggerHiddenUnmanaged: new Set(['secret']) })).toEqual(['error:emitter_config']);
  });
  it('each leaked column is judged against its own table', () => {
    const env = { ...baseEnv, tableColumns: cols, hiddenByState: new Map([['review', new Set(['price'])]]), triggerHidden: new Set(['secret']), saverCannotManage: false, triggerHiddenUnmanaged: new Set(['secret']) };
    expect(found(emitter({ a: '{{row.price}}' }), env)).toEqual(['warning:state_lock_writeback_copy']); // bound table: manager
    expect(found(emitter({ a: '{{row.price}}', b: '{{run.context.row.secret}}' }), env)).toEqual(['error:emitter_config']);
  });
  it('a bound-row column that only shares its key with a trigger-hidden column is not a leak', () => {
    const env = { ...baseEnv, tableColumns: cols, hiddenByState: new Map(), triggerHidden: new Set(['price']), triggerHiddenUnmanaged: new Set(['price']) };
    expect(found(emitter({ a: '{{row.price}}' }), env)).toEqual([]);
    expect(found(emitter({ a: '{{run.context.row.price}}' }), env)).toEqual(['error:emitter_config']);
  });
  it('is silent when the inputs send no trigger-hidden column, or there is no write-back', () => {
    const env = { ...baseEnv, tableColumns: null, triggerHidden: new Set(['secret']), triggerHiddenUnmanaged: new Set(['secret']) };
    expect(found(emitter({ memo: 'x' }), env)).toEqual([]);
    expect(found(emitter(viaContext, { writeBack: null }), env)).toEqual([]);
  });
});
