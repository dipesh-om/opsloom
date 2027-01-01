import type { ColumnDTO } from '@wb/types';
import { checkTransitionMappings } from '../../graph-check';
import { splitInput } from './input.stage';

// Task 10 review (B1, S3, S4, N4): where an input key may land. The commit stage writes `values.columns` past column
// levels, so only a declared, writable column (or an explicitly mapped writable one) may get a value.

const col = (key: string, over: Partial<ColumnDTO> = {}): ColumnDTO & { physicalName: string } =>
  ({ id: `id-${key}`, key, label: key, type: 'text', isSystem: false, deletedAt: null, required: false, defaultValue: null, statusWorkflowId: null, options: {}, physicalName: key, ...over }) as never;

const table = (...cols: (ColumnDTO & { physicalName: string })[]) => ({ columnsByKey: new Map(cols.map((c) => [c.key, c])) }) as never;
const tr = (mappings: unknown = {}) => ({ mappings }) as never;
const T = table(col('name'), col('created_at', { isSystem: true }), col('stage', { type: 'status', statusWorkflowId: 'wf' }));

describe('[engine] splitInput', () => {
  test('a declared writable field goes to its column; an undeclared one goes to the run context (B1)', () => {
    const v = splitInput({ transition: tr(), table: T }, { name: 'a', extra: 1 }, new Set(['extra2', 'name']));
    expect(v.columns).toEqual({ name: 'a' });
    expect(v.context).toEqual({ extra: 1 });
    // nothing declared (no form, no input_schema): nothing reaches a column
    const none = splitInput({ transition: tr(), table: T }, { name: 'a' });
    expect(none.columns).toEqual({});
    expect(none.context).toEqual({ name: 'a' });
  });

  test('declared system and status columns still go to the context (S4)', () => {
    const v = splitInput({ transition: tr(), table: T }, { created_at: 'x', stage: 'done', gone: 1 }, new Set(['created_at', 'stage']));
    expect(v.columns).toEqual({});
    expect(v.context).toEqual({ created_at: 'x', stage: 'done', gone: 1 });
  });

  test('an explicit {column} mapping to a writable column works; to an unwritable or unknown one it is 422 invalid_definition (S3)', () => {
    expect(splitInput({ transition: tr({ f: { column: 'name' } }), table: T }, { f: 'z' }).columns).toEqual({ name: 'z' });
    for (const target of ['created_at', 'stage', 'nope']) {
      expect(() => splitInput({ transition: tr({ f: { column: target } }), table: T }, { f: 1 })).toThrow(expect.objectContaining({ code: 'invalid_definition' }));
    }
    // a standalone run has no table: fail closed
    expect(() => splitInput({ transition: tr({ f: { column: 'name' } }), table: null }, { f: 1 })).toThrow(expect.objectContaining({ code: 'invalid_definition' }));
  });

  test('{run} mappings, and prototype keys (N4)', () => {
    const v = splitInput({ transition: tr({ f: { run: 'a.b' } }), table: null }, { f: 1, __proto__x: 2 });
    expect(v.context).toEqual({ a: { b: 1 }, __proto__x: 2 });
    const evil = JSON.parse('{"__proto__": {"x": 1}, "constructor": 2, "prototype": 3, "ok": 4}') as Record<string, unknown>;
    const w = splitInput({ transition: tr({ toString: 'x' }), table: null }, evil);
    expect(Object.keys(w.context)).toEqual(['ok']);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    // an inherited name is no mapping
    expect(splitInput({ transition: tr(), table: null }, { toString: 1 }).context).toEqual({ toString: 1 });
  });
});

describe('[engine] checkTransitionMappings without an input schema (S3)', () => {
  const env = { columns: [col('name'), col('stage', { type: 'status', statusWorkflowId: 'wf' })] as ColumnDTO[], runVariables: null };
  test('a column target must exist and be writable even for a form-pinned transition', () => {
    expect(() => checkTransitionMappings(env, 't', null, { f: { column: 'name' } })).not.toThrow();
    expect(() => checkTransitionMappings(env, 't', null, { f: { column: 'stage' } })).toThrow(expect.objectContaining({ code: 'invalid_definition' }));
    expect(() => checkTransitionMappings(env, 't', null, { f: { column: 'nope' } })).toThrow(expect.objectContaining({ code: 'invalid_definition' }));
    expect(() => checkTransitionMappings(env, 't', null, { f: { run: 'x' } })).not.toThrow();
  });
});
