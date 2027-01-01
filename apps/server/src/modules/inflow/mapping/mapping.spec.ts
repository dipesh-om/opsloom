import type { ColumnDTO, ColumnType, FunctionRef, InflowSync, JsonLogic, SyncMapping } from '@wb/types';
import type { RuleSource, RuleVersionLike } from '@wb/logic';
import { PlatformError } from '../../../common/errors';
import { applyMatches, mapRecord, matchKey, validateFilters, type MatchResolutions, type TransformRunner } from './mapping';
import { keyedRowHash, rowHash } from './row-hash';

const col = (key: string, type: ColumnType, overrides: Partial<ColumnDTO> = {}): ColumnDTO => ({
  id: `col_${key}`,
  tableId: 'tbl',
  key,
  label: key,
  type,
  position: 0,
  required: false,
  unique: false,
  defaultValue: null,
  options: {},
  rules: {},
  width: null,
  hidden: false,
  isSystem: false,
  linkTableId: null,
  linkOnDelete: null,
  statusWorkflowId: null,
  deletedAt: null,
  indexStatus: 'ready',
  calc: null,
  calcStatus: null,
  calcHiddenOverride: false,
  ...overrides,
});

const cols: ColumnDTO[] = [
  col('ext_id', 'text', { unique: true }),
  col('name', 'text'),
  col('amount', 'number'),
  col('tags', 'multi_select'),
  col('state', 'status'),
];
const NAME = 'col_name';
const EXT_ID = 'col_ext_id';
const fnRef: FunctionRef = { functionId: 'fn_1', versionId: 'fv_1', bindings: [] };

const m = (source: string, key: string): SyncMapping => ({ source, columnId: `col_${key}` });
const sync = (
  mapping: SyncMapping[],
  extra: { filters?: JsonLogic | null; upsertKeyColumnId?: string | null } = {},
): Pick<InflowSync, 'mapping' | 'filters' | 'upsertKeyColumnId'> => ({
  mapping,
  filters: extra.filters ?? null,
  upsertKeyColumnId: extra.upsertKeyColumnId === undefined ? EXT_ID : extra.upsertKeyColumnId,
});
const noFn: TransformRunner = async () => {
  throw new Error('no transform expected');
};

describe('[inflow] mapping engine', () => {
  test('[security] a record that maps a sensitive column hashes with the workspace key: stable run to run, and not the unkeyed hash of its values', async () => {
    const cs = [...cols, col('uid', 'sensitive')];
    const sy = sync([m('$.n', 'name'), m('$.u', 'uid')]);
    const hashKey = Buffer.alloc(32, 7);
    const a = await mapRecord({ n: 'Acme', u: 'FICTIONAL-VALUE-1' }, sy, cs, noFn, { hashKey });
    const b = await mapRecord({ n: 'Acme', u: 'FICTIONAL-VALUE-1' }, sy, cs, noFn, { hashKey });
    const changed = await mapRecord({ n: 'Acme', u: 'FICTIONAL-VALUE-2' }, sy, cs, noFn, { hashKey });
    expect(a.values.uid).toBe('FICTIONAL-VALUE-1');
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toBe(keyedRowHash(a.values, hashKey));
    expect(a.hash).not.toBe(rowHash(a.values));
    expect(a.hash).not.toBe(changed.hash);
    expect(a.hash).not.toBe(keyedRowHash(a.values, Buffer.alloc(32, 8)));
  });

  test('[security] a sensitive mapping without a key fails closed: the hash is never equal run to run', async () => {
    const cs = [...cols, col('uid', 'sensitive')];
    const sy = sync([m('$.n', 'name'), m('$.u', 'uid')]);
    const a = await mapRecord({ n: 'Acme', u: 'FICTIONAL-VALUE-1' }, sy, cs, noFn);
    const b = await mapRecord({ n: 'Acme', u: 'FICTIONAL-VALUE-1' }, sy, cs, noFn);
    expect(a.hash).not.toBe(b.hash);
    expect(a.hash).not.toBe(rowHash(a.values));
  });

  test('maps $.paths to column keys with validateCell coercion', async () => {
    const r = await mapRecord({ id: 7, n: 'Acme', amt: '12.50' }, sync([m('$.id', 'ext_id'), m('$.n', 'name'), m('$.amt', 'amount')]), cols, noFn);
    expect(r.values).toEqual({ ext_id: '7', name: 'Acme', amount: 12.5 });
    expect(r.errors).toEqual({});
    expect(r.key).toBe('7');
    expect(r.skipped).toBe(false);
    expect(r.hash).toBe(rowHash(r.values));
  });

  test('an invalid cell is a per-column error, other columns still map', async () => {
    const r = await mapRecord({ id: 1, amt: 'abc' }, sync([m('$.id', 'ext_id'), m('$.amt', 'amount')]), cols, noFn);
    expect(r.errors).toEqual({ amount: expect.any(String) });
    expect(r.values.ext_id).toBe('1');
    expect(r.values).not.toHaveProperty('amount');
  });

  test('a Function transform receives {value, record} and its output is the cell', async () => {
    const run = jest.fn<ReturnType<TransformRunner>, Parameters<TransformRunner>>(async (_ref, i) => ({
      ok: true as const,
      output: `${(i.record as { first: string }).first} ${String(i.value)}`,
    }));
    const r = await mapRecord({ first: 'Ada', last: 'L' }, sync([{ source: '$.last', columnId: NAME, transform: fnRef }], { upsertKeyColumnId: null }), cols, run);
    expect(run).toHaveBeenCalledWith(fnRef, { value: 'L', record: { first: 'Ada', last: 'L' } });
    expect(r.values.name).toBe('Ada L');
    expect(r.errors).toEqual({});
  });

  test('a failing transform is a per-column error', async () => {
    const run = jest.fn<ReturnType<TransformRunner>, Parameters<TransformRunner>>(async () => ({ ok: false as const, message: 'boom' }));
    const r = await mapRecord({ id: 'a1', last: 'L' }, sync([m('$.id', 'ext_id'), { source: '$.last', columnId: NAME, transform: fnRef }]), cols, run);
    expect(r.errors).toEqual({ name: 'boom' });
    expect(r.values).toEqual({ ext_id: 'a1' });
    expect(r.key).toBe('a1');
  });

  test('a transform output is still validated against the column', async () => {
    const run: TransformRunner = async () => ({ ok: true, output: 'not a number' });
    const r = await mapRecord({ id: 'a1' }, sync([m('$.id', 'ext_id'), { source: '$.id', columnId: 'col_amount', transform: fnRef }]), cols, run);
    expect(r.errors).toEqual({ amount: expect.any(String) });
  });

  test('filters: a record failing the JSONLogic filter is skipped', async () => {
    expect((await mapRecord({ status: 'draft' }, sync([], { filters: { '==': [{ var: 'status' }, 'live'] } }), cols, noFn)).skipped).toBe(true);
  });

  test('filters: a skipped record maps nothing and runs no transform', async () => {
    const run = jest.fn<ReturnType<TransformRunner>, Parameters<TransformRunner>>();
    const r = await mapRecord(
      { id: 1, status: 'draft' },
      sync([m('$.id', 'ext_id'), { source: '$.id', columnId: NAME, transform: fnRef }], { filters: { '==': [{ var: 'status' }, 'live'] } }),
      cols,
      run,
    );
    expect(r).toMatchObject({ skipped: true, values: {}, errors: {}, key: null });
    expect(run).not.toHaveBeenCalled();
  });

  test('filters: a passing record maps; nested var paths and array ops work', async () => {
    const filters = { and: [{ '==': [{ var: 'meta.status' }, 'live'] }, { in: ['vip', { var: 'tags' }] }, { some: [{ var: 'lines' }, { '>': [{ var: 'qty' }, 1] }] }] };
    const r = await mapRecord({ id: 2, meta: { status: 'live' }, tags: ['vip'], lines: [{ qty: 1 }, { qty: 3 }] }, sync([m('$.id', 'ext_id')], { filters }), cols, noFn);
    expect(r.skipped).toBe(false);
    expect(r.key).toBe('2');
  });

  test('filters cannot reach prototype properties of the record', async () => {
    const rec = { id: 1, s: 'abc', items: [1] };
    const passes = async (filters: JsonLogic) => !(await mapRecord(rec, sync([m('$.id', 'ext_id')], { filters }), cols, noFn)).skipped;
    // each probe would be true if `var` walked the prototype chain
    expect(await passes({ '!!': [{ var: '__proto__' }] })).toBe(false);
    expect(await passes({ '!!': [{ var: 'constructor' }] })).toBe(false);
    expect(await passes({ '!!': [{ var: 'toString' }] })).toBe(false);
    expect(await passes({ '==': [{ var: 'constructor.name' }, 'Object'] })).toBe(false);
    expect(await passes({ '!!': [{ var: 'items.constructor' }] })).toBe(false);
    expect(await passes({ '!!': [{ var: 's.constructor' }] })).toBe(false);
    expect(await passes({ '!!': [{ var: [{ cat: ['__pro', 'to__'] }] }] })).toBe(false); // computed path
    expect(await passes({ some: [{ var: 'items' }, { '!!': [{ var: 'constructor' }] }] })).toBe(false); // element scope
    expect(await passes({ '!': { missing: ['constructor', 'toString'] } })).toBe(false);
    expect(await passes({ '!': { missing_some: [1, ['constructor']] } })).toBe(false);
    // own properties still read, including a JSON own key named __proto__ and string/array lengths
    expect(await passes({ '==': [{ var: 's.length' }, 3] })).toBe(true);
    expect(await passes({ '==': [{ var: 'items.0' }, 1] })).toBe(true);
    expect(await passes({ '==': [{ cat: [{ missing: ['id', 'nope'] }] }, 'nope'] })).toBe(true);
    expect(await passes({ '!': { missing_some: [1, ['id', 'nope']] } })).toBe(true);
    const own = JSON.parse('{"id": 1, "__proto__": {"x": 1}}') as unknown;
    expect((await mapRecord(own, sync([m('$.id', 'ext_id')], { filters: { '==': [{ var: '__proto__.x' }, 1] } }), cols, noFn)).skipped).toBe(false);
  });

  test('dotted operators and log are refused (they would bypass the var rewrite or log record content)', async () => {
    const run = (filters: JsonLogic) => mapRecord({ id: 1, s: 'secret' }, sync([m('$.id', 'ext_id')], { filters }), cols, noFn);
    await expect(run({ 'var.prototype.constructor': 'constructor.name' } as unknown as JsonLogic)).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(run({ and: [true, { 'missing.prototype.constructor': ['toString'] }] } as unknown as JsonLogic)).rejects.toMatchObject({ code: 'invalid_config' });
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(run({ log: { var: 's' } } as unknown as JsonLogic)).rejects.toMatchObject({ code: 'invalid_config' });
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  test('an unknown JSONLogic operator is invalid_config', async () => {
    await expect(mapRecord({ id: 1 }, sync([m('$.id', 'ext_id')], { filters: { nope: [1] } }), cols, noFn)).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(mapRecord({ id: 1 }, sync([m('$.id', 'ext_id')], { filters: { nope: [1] } }), cols, noFn)).rejects.toBeInstanceOf(PlatformError);
  });

  test('missing upsert key value is an error on the key column', async () => {
    const r = await mapRecord({ n: 'Acme' }, sync([m('$.id', 'ext_id'), m('$.n', 'name')]), cols, noFn);
    expect(r.key).toBeNull();
    expect(r.errors.ext_id).toBe('Upsert key is empty');
    expect(r.values.name).toBe('Acme');
    const blank = await mapRecord({ id: '  ' }, sync([m('$.id', 'ext_id')]), cols, noFn);
    expect(blank.key).toBeNull();
    expect(blank.errors.ext_id).toBe('Upsert key is empty');
  });

  test('a key column that fails validation keeps its own error', async () => {
    const r = await mapRecord({ id: { nested: true } }, sync([m('$.id', 'ext_id')]), cols, noFn);
    expect(r.key).toBeNull();
    expect(r.errors.ext_id).toEqual(expect.any(String));
    expect(r.errors.ext_id).not.toBe('Upsert key is empty');
  });

  test('without an upsert key the record appends (key null, no error)', async () => {
    const r = await mapRecord({ n: 'x' }, sync([m('$.n', 'name')], { upsertKeyColumnId: null }), cols, noFn);
    expect(r).toMatchObject({ key: null, errors: {}, values: { name: 'x' } });
  });

  test('status and system columns are refused per column; unknown columns are an error', async () => {
    const r = await mapRecord(
      { id: 1, s: 'open' },
      sync([m('$.id', 'ext_id'), m('$.s', 'state'), { source: '$.s', columnId: 'col_gone' }]),
      [...cols, col('gone', 'text', { deletedAt: '2026-01-01T00:00:00Z' })],
      noFn,
    );
    expect(r.errors).toEqual({ state: 'Written only by the workflow', col_gone: expect.any(String) });
    expect(r.values).toEqual({ ext_id: '1' });
  });

  test('an unsupported source path is invalid_config', async () => {
    await expect(mapRecord({ id: 1 }, sync([m('$..id', 'ext_id')]), cols, noFn)).rejects.toMatchObject({ code: 'invalid_config' });
  });

  test('rowHash is stable under key order', () => expect(rowHash({ a: 1, b: 'x' })).toBe(rowHash({ b: 'x', a: 1 })));

  test('rowHash is sha256 hex, sorts nested objects, keeps array order, and distinguishes types', () => {
    const h = rowHash({ a: 1 });
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(require('node:crypto').createHash('sha256').update('{"a":1}').digest('hex'));
    const link1 = { l: { id: 'r1', displayId: 'R-1' } } as unknown as Record<string, never>;
    const link2 = { l: { displayId: 'R-1', id: 'r1' } } as unknown as Record<string, never>;
    expect(rowHash(link1)).toBe(rowHash(link2));
    expect(rowHash({ t: ['a', 'b'] })).not.toBe(rowHash({ t: ['b', 'a'] }));
    expect(rowHash({ a: 1 })).not.toBe(rowHash({ a: '1' }));
    expect(rowHash({ a: null })).not.toBe(rowHash({}));
    expect(rowHash({ f: [{ path: 'p', name: 'n', size: 1, mime: 'm' }] })).toBe(rowHash({ f: [{ mime: 'm', size: 1, name: 'n', path: 'p' }] }));
  });
});

describe('[rules] inflow filters and transforms', () => {
  const expr = (key: string, inputs: Record<string, unknown>, body: unknown, output: string, params: Record<string, unknown> = {}): RuleVersionLike =>
    ({ key, versionNo: 1, definition: { kind: 'expression', inputs, params, body, output: { type: output }, tests: [] } }) as unknown as RuleVersionLike;
  const versions: Record<string, RuleVersionLike> = {
    is_site_visit: expr('is_site_visit', { service_uuid: { type: 'text', required: true } }, { in: [{ var: 'service_uuid' }, { param: 'rentals' }] }, 'boolean', {
      rentals: { type: { list: 'text' }, value: ['svc-rental'] },
    }),
    cents: expr('cents', { value: { type: 'number', required: true } }, { '*': [{ var: 'value' }, 100] }, 'number'),
    day_of: expr('day_of', { at: { type: 'datetime', required: true } }, { local_date: [{ var: 'at' }, 'Asia/Kolkata'] }, 'date'),
  };
  const seen: string[] = [];
  const rules: RuleSource = {
    resolve: (key, { asOf }) => {
      seen.push(`${key}@${asOf}`);
      return versions[key] ?? null;
    },
    exists: (key) => key in versions,
  };
  const trips = [col('ext_id', 'text', { unique: true }), col('cash_collected', 'number'), col('day', 'date'), col('name', 'text')];
  const fullSync = (mapping: SyncMapping[], filters: JsonLogic | null = null) => ({ mapping, filters, upsertKeyColumnId: 'col_ext_id' });
  const logic = { rules, asOfFor: () => '2026-09-10' };

  test('[rules] an is_site_visit filter skips non-rental records', async () => {
    const filters = { rule: ['is_site_visit', { service_uuid: { var: 'service' } }] } as JsonLogic;
    const s = fullSync([m('$.id', 'ext_id')], filters);
    const rental = await mapRecord({ id: 'a', service: 'svc-rental' }, s, trips, noFn, logic);
    const other = await mapRecord({ id: 'b', service: 'svc-go' }, s, trips, noFn, logic);
    expect(rental.skipped).toBe(false);
    expect(rental.values).toEqual({ ext_id: 'a' });
    expect(other.skipped).toBe(true);
  });

  test('[rules] a record whose as-of value is not a date is a record error and is not mapped', async () => {
    const s = fullSync([m('$.id', 'ext_id')]);
    const r = await mapRecord({ id: 'a' }, s, trips, noFn, { rules, asOfFor: () => '2026-09-10', asOfError: () => 'The as-of value at $.at is not a valid date' });
    expect(r.skipped).toBe(false);
    expect(r.values).toEqual({});
    expect(r.errors).toEqual({ asOf: 'The as-of value at $.at is not a valid date' });
  });

  test('[rules] a filter of old operators does not touch the rule source', async () => {
    seen.length = 0;
    const s = fullSync([m('$.id', 'ext_id')], { '==': [{ var: 'service' }, 'x'] } as JsonLogic);
    expect((await mapRecord({ id: 'a', service: 'x' }, s, trips, noFn, logic)).skipped).toBe(false);
    expect(seen).toEqual([]);
  });

  test('[rules] an expression transform turns a negative cash_collected positive', async () => {
    const s = fullSync([m('$.id', 'ext_id'), { source: '$.cash', columnId: 'col_cash_collected', transform: { expression: { '-': [0, { var: 'value' }] } } }]);
    const r = await mapRecord({ id: 'a', cash: -250 }, s, trips, noFn, logic);
    expect(r.errors).toEqual({});
    expect(r.values).toEqual({ ext_id: 'a', cash_collected: 250 });
    // the row hash covers mapped values only
    expect(r.hash).toBe(rowHash(r.values));
  });

  test('[rules] an expression transform also reads the whole record', async () => {
    const s = fullSync([m('$.id', 'ext_id'), { source: '$.first', columnId: 'col_name', transform: { expression: { cat: [{ var: 'value' }, ' ', { var: 'record.last' }] } } }]);
    const r = await mapRecord({ id: 'a', first: 'Ada', last: 'Lovelace' }, s, trips, noFn, logic);
    expect(r.values.name).toBe('Ada Lovelace');
  });

  test('[rules] a rule transform runs the rule version in force on the record date', async () => {
    seen.length = 0;
    const s = fullSync([m('$.id', 'ext_id'), { source: '$.cash', columnId: 'col_cash_collected', transform: { rule: 'cents', inputs: { value: { input: 'value' } } } }]);
    const r = await mapRecord({ id: 'a', cash: 2.5 }, s, trips, noFn, { rules, asOfFor: () => '2026-03-01' });
    expect(r.values.cash_collected).toBe(250);
    expect(seen).toEqual(['cents@2026-03-01']);
  });

  test('[rules] a rule transform maps its inputs by name when no mapping is given', async () => {
    const s = fullSync([m('$.id', 'ext_id'), { source: '$.cash', columnId: 'col_cash_collected', transform: { rule: 'cents' } }]);
    expect((await mapRecord({ id: 'a', cash: 3 }, s, trips, noFn, logic)).values.cash_collected).toBe(300);
  });

  test('[rules] a datetime goes through a rule transform into a date column', async () => {
    const s = fullSync([m('$.id', 'ext_id'), { source: '$.at', columnId: 'col_day', transform: { rule: 'day_of', inputs: { at: { input: 'value' } } } }]);
    const r = await mapRecord({ id: 'a', at: '2026-09-10T21:00:00.000Z' }, s, trips, noFn, logic);
    expect(r.values.day).toBe('2026-09-11');
  });

  test('[rules] a rule or expression transform error is a per-column error and the other columns still map', async () => {
    const s = fullSync([
      m('$.id', 'ext_id'),
      { source: '$.cash', columnId: 'col_cash_collected', transform: { rule: 'cents' } },
      { source: '$.name', columnId: 'col_name', transform: { rule: 'gone' } },
    ]);
    const r = await mapRecord({ id: 'a', name: 'x' }, s, trips, noFn, logic);
    expect(r.values).toEqual({ ext_id: 'a' });
    expect(Object.keys(r.errors).sort()).toEqual(['cash_collected', 'name']);
    const bad = await mapRecord({ id: 'a', cash: 1 }, fullSync([m('$.id', 'ext_id'), { source: '$.cash', columnId: 'col_cash_collected', transform: { expression: { '/': [1, 0] } } }]), trips, noFn, logic);
    expect(Object.keys(bad.errors)).toEqual(['cash_collected']);
    expect(bad.errors.cash_collected).toMatch(/^The expression failed \(\w+\)$/);
  });

  test('[rules] filter and transform errors carry the error code, never a cell value from the evaluator message', async () => {
    const secret = 'TOP-SECRET-CELL';
    const f = fullSync([m('$.id', 'ext_id')], { rule: ['is_site_visit', { service_uuid: { var: 'service' } }, { version: 99 }] } as JsonLogic);
    const r1 = await mapRecord({ id: 'a', service: secret }, f, trips, noFn, logic);
    const t = fullSync([m('$.id', 'ext_id'), { source: '$.cash', columnId: 'col_cash_collected', transform: { rule: 'cents' } }]);
    const r2 = await mapRecord({ id: 'a', cash: secret }, t, trips, noFn, logic);
    const e = fullSync([m('$.id', 'ext_id'), { source: '$.cash', columnId: 'col_cash_collected', transform: { expression: { '+': [{ var: 'value' }, 1] } } }]);
    const r3 = await mapRecord({ id: 'a', cash: secret }, e, trips, noFn, logic);
    expect(JSON.stringify([r1.errors, r2.errors, r3.errors])).not.toContain(secret);
  });

  test('[rules] a filter that cannot be evaluated is a record error, not a skip, and the other records still map', async () => {
    const s = fullSync([m('$.id', 'ext_id')], { rule: ['gone', { x: { var: 'service' } }] } as JsonLogic);
    const bad = await mapRecord({ id: 'a', service: 'x' }, s, trips, noFn, logic);
    expect(bad.skipped).toBe(false);
    expect(bad.values).toEqual({});
    expect(Object.keys(bad.errors)).toEqual(['filter']);
    expect(bad.errors.filter).toMatch(/^Filter could not be evaluated: rule error: \w+$/); // was /gone/: the message is now the code only
    // no version in force on the record date is the same
    const none = await mapRecord({ id: 'a', service: 'x' }, fullSync([m('$.id', 'ext_id')], { rule: ['is_site_visit', { service_uuid: { var: 'service' } }] } as JsonLogic), trips, noFn, {
      rules: { resolve: () => null, exists: () => true },
      asOfFor: () => '2019-01-01',
    });
    expect(none.skipped).toBe(false);
    expect(Object.keys(none.errors)).toEqual(['filter']);
    // a plain false still skips, and a record that evaluates fine maps
    const ok = fullSync([m('$.id', 'ext_id')], { rule: ['is_site_visit', { service_uuid: { var: 'service' } }] } as JsonLogic);
    expect((await mapRecord({ id: 'b', service: 'svc-go' }, ok, trips, noFn, logic)).skipped).toBe(true);
    expect((await mapRecord({ id: 'c', service: 'svc-rental' }, ok, trips, noFn, logic)).values).toEqual({ ext_id: 'c' });
  });

  test('[rules] validateFilters accepts the superset allowlist and still refuses unknown operators', () => {
    expect(() => validateFilters({ rule: ['is_site_visit', {}] } as JsonLogic)).not.toThrow();
    expect(() => validateFilters({ and: [{ '==': [{ var: 'a' }, 1] }, { local_date: [{ var: 'at' }, 'UTC'] }] } as JsonLogic)).not.toThrow();
    expect(() => validateFilters({ log: [1] } as JsonLogic)).toThrow(PlatformError);
    expect(() => validateFilters({ nope: [1] } as JsonLogic)).toThrow(PlatformError);
  });
});

describe('[inflow] mapping a link column by reference', () => {
  const LINKED = 'col_drawdown_ref';
  const linkCols: ColumnDTO[] = [
    col('ext_id', 'text', { unique: true }),
    col('name', 'text'),
    col('drawdown', 'link', { linkTableId: 'tbl_drawdowns' }),
    col('uid', 'sensitive'),
  ];
  const matched = (source = '$.ref', extra: Partial<SyncMapping> = {}): SyncMapping => ({ source, columnId: 'col_drawdown', matchBy: { columnId: LINKED }, ...extra });
  const R = '8d2f6c1e-0000-4000-8000-00000000000a';
  const modes = new Map<string, 'ci_trim' | 'exact'>([['drawdown', 'ci_trim']]);
  const resolved = (value: string, outcome: { rowId: string } | { error: string }): MatchResolutions => new Map([['drawdown', new Map([[matchKey('ci_trim', value), outcome]])]]);

  test('a matchBy value is left pending: no value, no error, no key, no hash yet', async () => {
    const r = await mapRecord({ ext: 'a', ref: 'DD-0002' }, sync([m('$.ext', 'ext_id'), matched()]), linkCols, noFn);
    expect(r.pending).toEqual({ drawdown: 'DD-0002' });
    expect(r.values.drawdown).toBeUndefined();
    expect(r.errors).not.toHaveProperty('drawdown');
    expect(r.hash).toBe('');
    expect(r.key).toBeNull();
  });

  test('a numeric reference is looked up as its decimal text', async () => {
    const r = await mapRecord({ ext: 'a', ref: 12345 }, sync([m('$.ext', 'ext_id'), matched()]), linkCols, noFn);
    expect(r.pending).toEqual({ drawdown: '12345' });
    expect(r.errors).not.toHaveProperty('drawdown');
  });

  test('a transform runs first: the match is on its output', async () => {
    const t = matched('$.ref', { transform: { expression: { cat: ['DD-', { var: 'value' }] } } as never });
    const r = await mapRecord({ ext: 'a', ref: '0002' }, sync([m('$.ext', 'ext_id'), t]), linkCols, noFn);
    expect(r.pending).toEqual({ drawdown: 'DD-0002' });
  });

  test('an empty or null source is not pending: the link is cleared', async () => {
    for (const ref of [null, '']) {
      const r = await mapRecord({ ext: 'a', ref }, sync([m('$.ext', 'ext_id'), matched()]), linkCols, noFn);
      expect(r.pending).toEqual({});
      expect(r.values.drawdown).toBeNull();
      expect(r.hash).not.toBe('');
    }
  });

  test('a record without matchBy maps as before, nothing pending', async () => {
    const r = await mapRecord({ ext: 'a', n: 'x' }, sync([m('$.ext', 'ext_id'), m('$.n', 'name')]), linkCols, noFn);
    expect(r.pending).toEqual({});
    expect(r.hash).toBe(rowHash(r.values));
  });

  test('applyMatches puts the row id in and seals: the hash equals the one for the id written directly', async () => {
    const sy = sync([m('$.ext', 'ext_id'), matched()]);
    const pending = await mapRecord({ ext: 'a', ref: ' dd-0002 ' }, sy, linkCols, noFn);
    const sealed = applyMatches(pending, resolved(' dd-0002 ', { rowId: R }), modes, sy, linkCols);
    expect(sealed.values.drawdown).toBe(R);
    expect(sealed.pending).toEqual({});
    expect(sealed.key).toBe('a');
    const direct = await mapRecord({ ext: 'a', ref: R }, sync([m('$.ext', 'ext_id'), m('$.ref', 'drawdown')]), linkCols, noFn);
    expect(sealed.hash).toBe(direct.hash);
  });

  test('applyMatches puts an outcome error on the column and keeps the other values', async () => {
    const sy = sync([m('$.ext', 'ext_id'), m('$.n', 'name'), matched()]);
    const pending = await mapRecord({ ext: 'a', n: 'x', ref: 'DD-9' }, sy, linkCols, noFn);
    const sealed = applyMatches(pending, resolved('DD-9', { error: 'No row in "Drawdowns" has Reference "DD-9"' }), modes, sy, linkCols);
    expect(sealed.errors.drawdown).toBe('No row in "Drawdowns" has Reference "DD-9"');
    expect(sealed.values).toMatchObject({ ext_id: 'a', name: 'x' });
  });

  test('the same reference twice in a file resolves both records', async () => {
    const sy = sync([m('$.ext', 'ext_id'), matched()]);
    const res = resolved('DD-1', { rowId: R });
    const a = applyMatches(await mapRecord({ ext: 'a', ref: 'DD-1' }, sy, linkCols, noFn), res, modes, sy, linkCols);
    const b = applyMatches(await mapRecord({ ext: 'b', ref: 'dd-1 ' }, sy, linkCols, noFn), res, modes, sy, linkCols);
    expect([a.values.drawdown, b.values.drawdown]).toEqual([R, R]);
  });

  test('[security] with a sensitive column the keyed hash is stable across re-imports once references resolve', async () => {
    const sy = sync([m('$.ext', 'ext_id'), m('$.u', 'uid'), matched()]);
    const hashKey = Buffer.alloc(32, 7);
    const seal = async () => applyMatches(await mapRecord({ ext: 'a', u: 'FICTIONAL-VALUE-1', ref: 'DD-1' }, sy, linkCols, noFn, { hashKey }), resolved('DD-1', { rowId: R }), modes, sy, linkCols, { hashKey });
    const a = await seal();
    const b = await seal();
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toBe(keyedRowHash(a.values, hashKey));
  });
});
