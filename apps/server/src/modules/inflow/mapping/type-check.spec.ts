import type { ColumnDTO, ColumnType, InflowSyncInput, SyncMapping, TypeSchema } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { assertSyncTypes, checkSyncTypes } from './type-check';

const col = (key: string, type: ColumnType, overrides: Partial<ColumnDTO> = {}): ColumnDTO => ({
  id: `col_${key}`, tableId: 'tbl', key, label: key, type, position: 0, required: false, unique: false, defaultValue: null,
  options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null,
  statusWorkflowId: null, deletedAt: null, indexStatus: 'ready', calc: null, calcStatus: null, calcHiddenOverride: false, ...overrides,
});
const cols: ColumnDTO[] = [
  col('ext_id', 'text'), col('name', 'long_text'), col('amount', 'number'), col('state', 'status'),
  col('created_at', 'created_at', { isSystem: true }),
];
const num = (): TypeSchema => ({ type: 'number', 'x-wb-type': 'number' });
const str = (): TypeSchema => ({ type: 'string', 'x-wb-type': 'text' });
const obj = (properties: Record<string, TypeSchema>): TypeSchema => ({ type: 'object', 'x-wb-type': 'object', properties });
const m = (source: string, key: string, transform?: SyncMapping['transform']): SyncMapping => ({ source, columnId: `col_${key}`, ...(transform ? { transform } : {}) });
const input = (mapping: SyncMapping[]): InflowSyncInput => ({ mapping }) as InflowSyncInput;
const fnRef = { functionId: 'fn_1', versionId: 'fv_1', bindings: [] };

describe('[inflow] sync type check (design time)', () => {
  const schema = obj({ id: num(), amt: str(), nested: obj({ n: num() }) });

  test('a link column matched by reference takes a number or text source; without matchBy it does not', () => {
    const link = col('drawdown', 'link', { linkTableId: 'tbl_2' });
    const by = (key: string): SyncMapping => ({ ...m(key, 'drawdown'), matchBy: { columnId: 'col_reference' } });
    expect(checkSyncTypes(input([by('$.id')]), [link], schema, new Map())).toEqual([]);
    expect(checkSyncTypes(input([by('$.amt')]), [link], schema, new Map())).toEqual([]);
    expect(checkSyncTypes(input([m('$.id', 'drawdown')]), [link], schema, new Map())).not.toEqual([]);
  });

  test('number source into a text column is assignable; string into number is not', () => {
    expect(checkSyncTypes(input([m('$.id', 'ext_id')]), cols, schema, new Map())).toEqual([]);
    expect(checkSyncTypes(input([m('$.id', 'name')]), cols, schema, new Map())).toEqual([]);
    const issues = checkSyncTypes(input([m('$.amt', 'amount')]), cols, schema, new Map());
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ path: 'mapping[0]' });
  });

  test('nested paths resolve; unknown source paths are not checked', () => {
    expect(checkSyncTypes(input([m('$.nested.n', 'amount')]), cols, schema, new Map())).toEqual([]);
    expect(checkSyncTypes(input([m('$.missing', 'amount')]), cols, schema, new Map())).toEqual([]);
  });

  test('a transform is checked by its output schema, not the source type', () => {
    const outs = new Map([['fv_1', num()]]);
    expect(checkSyncTypes(input([m('$.amt', 'amount', fnRef)]), cols, schema, outs)).toEqual([]);
    expect(checkSyncTypes(input([m('$.id', 'amount', fnRef)]), cols, schema, new Map([['fv_1', str()]]))[0]).toMatchObject({ path: 'mapping[0]' });
    expect(checkSyncTypes(input([m('$.id', 'amount', fnRef)]), cols, schema, new Map())).toEqual([]);
  });

  test('mapping a code_sequence column is refused with a clear message', () => {
    const withCode = [...cols, col('code', 'code_sequence', { options: { pattern: 'AAAA0000' } })];
    const issues = checkSyncTypes(input([m('$.amt', 'code')]), withCode, schema, new Map());
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toMatch(/assigned by the database/);
  });
  test('mapping a status or system column is refused', () => {
    expect(checkSyncTypes(input([m('$.id', 'state')]), cols, schema, new Map())[0]).toMatchObject({ path: 'mapping[0]' });
    expect(checkSyncTypes(input([m('$.id', 'created_at')]), cols, schema, new Map())[0]).toMatchObject({ path: 'mapping[0]' });
  });

  test('null recordSchema skips source checks but still refuses status/system targets', () => {
    expect(checkSyncTypes(input([m('$.amt', 'amount')]), cols, null, new Map())).toEqual([]);
    expect(checkSyncTypes(input([m('$.amt', 'state')]), cols, null, new Map())).toHaveLength(1);
  });

  test('assertSyncTypes throws type_mismatch with boundary inflow.mapping', () => {
    expect(() => assertSyncTypes(input([m('$.id', 'amount')]), cols, schema, new Map())).not.toThrow();
    try {
      assertSyncTypes(input([m('$.amt', 'amount')]), cols, schema, new Map());
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('type_mismatch');
      expect((e as PlatformError).details).toMatchObject({ boundary: 'inflow.mapping', issues: [{ path: 'mapping[0]' }] });
    }
  });

  describe('review fixes', () => {
    const rcols: ColumnDTO[] = [
      ...cols,
      col('req_text', 'text', { required: true }),
      col('req_num', 'number', { required: true }),
      col('mail', 'email'),
      col('site', 'url'),
      col('pick', 'single_select', { options: { choices: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }] } }),
      col('gone', 'text', { deletedAt: '2026-01-01T00:00:00Z' as never }),
      col('sysish', 'auto_number'),
    ];
    const req = (properties: Record<string, TypeSchema>, required: string[]): TypeSchema => ({ ...obj(properties), required });
    const nullable = (s: TypeSchema): TypeSchema => ({ ...s, type: [s.type as 'number', 'null'] });
    const run = (mapping: SyncMapping[], schema: TypeSchema | null, outs = new Map<string, TypeSchema>()) => checkSyncTypes(input(mapping), rcols, schema, outs);

    test('nullable number into a required text column fails; non-null passes; nullable into optional text passes', () => {
      expect(run([m('$.id', 'req_text')], req({ id: nullable(num()) }, ['id']))[0]).toMatchObject({ path: 'mapping[0]', message: 'May be empty, but the target is required' });
      expect(run([m('$.id', 'req_text')], req({ id: num() }, ['id']))).toEqual([]);
      expect(run([m('$.id', 'ext_id')], req({ id: nullable(num()) }, ['id']))).toEqual([]);
    });

    test('an optional or missing property into a required column fails; a required one passes', () => {
      expect(run([m('$.n', 'req_num')], req({ n: num() }, []))[0]).toMatchObject({ message: 'May be empty, but the target is required' });
      expect(run([m('$.n', 'req_num')], req({ n: num() }, ['n']))).toEqual([]);
      expect(run([m('$.a.n', 'req_num')], req({ a: req({ n: num() }, []) }, ['a']))).toHaveLength(1);
      expect(run([m('$.id', 'req_text')], req({ id: num() }, []))).toHaveLength(1);
    });

    test('array item paths are optional; nested list and file items', () => {
      const list = { type: 'array', 'x-wb-type': 'list', items: num() } as TypeSchema;
      expect(run([m('$.xs["0"]', 'req_num')], req({ xs: list }, ['xs']))).toHaveLength(1);
      expect(run([m('$.xs["0"]', 'amount')], req({ xs: list }, ['xs']))).toEqual([]);
      const files = { type: 'array', 'x-wb-type': 'list', items: str() } as TypeSchema;
      expect(run([m('$.fs', 'amount')], req({ fs: files }, ['fs']))[0]!.path).toBe('mapping[0]');
      const nested = run([m('$.xs', 'name')], req({ xs: list }, ['xs']));
      for (const i of nested) expect(i.path).not.toContain('.[');
    });

    test('number into email, url, select is still refused', () => {
      for (const k of ['mail', 'site', 'pick']) expect(run([m('$.id', k)], req({ id: num() }, ['id']))).toHaveLength(1);
    });

    test('unknown and deleted column ids are issues', () => {
      expect(run([{ source: '$.id', columnId: 'col_nope' }], null)[0]).toMatchObject({ path: 'mapping[0]', message: 'Unknown column' });
      expect(run([m('$.id', 'gone')], null)[0]).toMatchObject({ message: 'Unknown column' });
    });

    test('a transform with versionId null is skipped', () => {
      expect(run([m('$.id', 'amount', { functionId: 'fn_1', versionId: null, bindings: [] })], schema)).toEqual([]);
    });

    test('a system-kind column with isSystem false is refused', () => {
      expect(run([m('$.id', 'sysish')], null)).toHaveLength(1);
    });

    test('an invalid source path is an issue, even with a null recordSchema', () => {
      expect(run([m('nope', 'amount')], null)[0]).toMatchObject({ path: 'mapping[0]' });
      expect(run([m('$.a[*]', 'amount')], schema)[0]).toMatchObject({ path: 'mapping[0]' });
    });
  });
});
