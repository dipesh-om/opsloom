import { type AccessLevel, type ColumnType, type EffectiveAccess, RowDTOSchema, type TableMeta } from '@wb/types';
import type { PhysicalColumnDTO } from '../tables/table-catalog';
import { displayId, toRowDTO } from './row-mapper';

const TABLE_ID = '0192f000-0000-7000-8000-000000000001';
const ROW_ID = '0192f000-0000-7000-8000-0000000000aa';
const LINK_TABLE = '0192f000-0000-7000-8000-0000000000ff';
const LINK_ID = '0192f000-0000-7000-8000-0000000000bb';
const USER_ID = '0192f000-0000-7000-8000-0000000000cc';

const SYSTEM: Record<string, ColumnType> = {
  row_no: 'auto_number',
  created_at: 'created_at',
  updated_at: 'updated_at',
  created_by: 'created_by',
  updated_by: 'updated_by',
};

let seq = 0;
function col(key: string, type: ColumnType, extra: Partial<PhysicalColumnDTO> = {}): PhysicalColumnDTO {
  seq += 1;
  const id = `0192f000-0000-7000-8000-${String(seq).padStart(12, '0')}`;
  const isSystem = key in SYSTEM;
  return {
    id,
    tableId: TABLE_ID,
    key,
    label: key,
    type,
    position: seq,
    required: false,
    unique: false,
    defaultValue: null,
    options: {},
    rules: {},
    width: null,
    hidden: false,
    isSystem,
    linkTableId: type === 'link' ? LINK_TABLE : null,
    linkOnDelete: type === 'link' ? 'set_null' : null,
    statusWorkflowId: null,
    deletedAt: null,
    indexStatus: 'ready',
    calc: null,
    calcStatus: null,
    calcHiddenOverride: false,
    physicalName: key,
    ...extra,
  };
}

function metaOf(cols: PhysicalColumnDTO[], prefix = 'VEN'): TableMeta {
  const all = [...Object.entries(SYSTEM).map(([k, t]) => col(k, t)), ...cols];
  return {
    table: {
      id: TABLE_ID,
      workspaceId: '0192f000-0000-7000-8000-0000000000ee',
      moduleId: '0192f000-0000-7000-8000-0000000000dd',
      key: 'vendors',
      name: 'Vendors',
      singularName: 'Vendor',
      icon: null,
      color: null,
      position: 0,
      recordPrefix: prefix,
      titleColumnId: null,
      settings: {},
      archivedAt: null,
      ddlInProgress: false,
      columns: all,
      workflows: [],
      checks: [],
    },
    schema: 'data_x',
    physicalName: 'vendors',
    columnsByKey: new Map(all.filter((c) => c.deletedAt === null).map((c) => [c.key, c])),
    schemaVersion: 3,
    hasRowSubscribers: true,
    rowSequence: 'data_x.s_x',
  };
}

function accessOf(meta: TableMeta, overrides: Record<string, AccessLevel> = {}): EffectiveAccess {
  const columns: Record<string, AccessLevel> = {};
  for (const c of meta.table.columns) columns[c.key] = c.isSystem ? 'read' : 'edit';
  return { tableId: meta.table.id, actions: ['view'], columns: { ...columns, ...overrides }, transitions: {}, startable: [], canManage: false };
}

function baseRec(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ROW_ID,
    row_no: '7', // bigint comes back as a string from pg
    created_at: new Date('2026-09-27T10:00:00.123Z'),
    created_by: USER_ID,
    updated_at: '2026-09-27T11:00:00.000Z',
    updated_by: null,
    version: 3,
    archived_at: null,
    ...extra,
  };
}

const phys = (meta: TableMeta, key: string): string => meta.columnsByKey.get(key)!.physicalName;

/** Runs fn with process.env.TZ set, restoring it afterwards (Node re-reads TZ on assignment). */
function withTZ<T>(tz: string, fn: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
}

describe('[rows] row mapper', () => {
  test('displayId never truncates row numbers above 9999', () => {
    expect(displayId('VEN', 7)).toBe('VEN-0007');
    expect(displayId('VEN', 12345)).toBe('VEN-12345');
    expect(displayId('VEN', 9999)).toBe('VEN-9999');
  });

  test('numeric strings become numbers; link becomes LinkRef', () => {
    const meta = metaOf([col('x', 'number'), col('l', 'link')]);
    const dto = toRowDTO(meta, baseRec({ [phys(meta, 'x')]: '12.50', [phys(meta, 'l')]: LINK_ID }), accessOf(meta), new Map([[`${LINK_TABLE}:${LINK_ID}`, 'Acme']]));
    expect(dto.values).toEqual({ x: 12.5, l: { id: LINK_ID, title: 'Acme' } });
    expect(dto.rowNo).toBe(7);
    expect(dto.displayId).toBe('VEN-0007');
  });

  test('row fields follow RowDTO and parse with RowDTOSchema', () => {
    const meta = metaOf([col('name', 'text')]);
    const dto = toRowDTO(meta, baseRec({ [phys(meta, 'name')]: 'Acme', archived_at: '2026-09-28T00:00:00Z' }), accessOf(meta));
    expect(RowDTOSchema.strict().parse(dto)).toEqual({
      id: ROW_ID,
      rowNo: 7,
      displayId: 'VEN-0007',
      version: 3,
      createdAt: '2026-09-27T10:00:00.123Z',
      createdBy: USER_ID,
      updatedAt: '2026-09-27T11:00:00.000Z',
      updatedBy: null,
      archivedAt: '2026-09-28T00:00:00.000Z',
      values: { name: 'Acme' },
      ruleIssues: [],
    });
  });

  test('every column type maps to its read shape', () => {
    const meta = metaOf([
      col('text', 'text'),
      col('long_text', 'long_text'),
      col('email', 'email'),
      col('url', 'url'),
      col('phone', 'phone'),
      col('number', 'number'),
      col('currency', 'currency'),
      col('date', 'date'),
      col('datetime', 'datetime'),
      col('checkbox', 'checkbox'),
      col('single_select', 'single_select'),
      col('multi_select', 'multi_select'),
      col('member', 'member'),
      col('link', 'link'),
      col('file', 'file'),
      col('status', 'status'),
    ]);
    const file = [{ path: 'ws/t/r/a.pdf', name: 'a.pdf', size: 10, mime: 'application/pdf' }];
    const rec = baseRec({
      [phys(meta, 'text')]: 'Acme',
      [phys(meta, 'long_text')]: 'line 1\nline 2',
      [phys(meta, 'email')]: 'a@b.co',
      [phys(meta, 'url')]: 'https://x.io',
      [phys(meta, 'phone')]: '+919000000008',
      [phys(meta, 'number')]: '0',
      [phys(meta, 'currency')]: '12.35',
      [phys(meta, 'date')]: '2026-09-27',
      [phys(meta, 'datetime')]: '2026-09-27 06:00:00+05:30',
      [phys(meta, 'checkbox')]: false,
      [phys(meta, 'single_select')]: 'a',
      [phys(meta, 'multi_select')]: ['a', 'b'],
      [phys(meta, 'member')]: USER_ID,
      [phys(meta, 'link')]: LINK_ID,
      [phys(meta, 'file')]: file,
      [phys(meta, 'status')]: 'draft',
    });
    const dto = toRowDTO(meta, rec, accessOf(meta), new Map([[`${LINK_TABLE}:${LINK_ID}`, 'VEN-0001']]));
    expect(dto.values).toEqual({
      text: 'Acme',
      long_text: 'line 1\nline 2',
      email: 'a@b.co',
      url: 'https://x.io',
      phone: '+919000000008',
      number: 0,
      currency: 12.35,
      date: '2026-09-27',
      datetime: '2026-09-27T00:30:00.000Z',
      checkbox: false,
      single_select: 'a',
      multi_select: ['a', 'b'],
      member: USER_ID,
      link: { id: LINK_ID, title: 'VEN-0001' },
      file,
      status: 'draft',
    });
    expect(() => RowDTOSchema.parse(dto)).not.toThrow();
  });

  test('null stays null for every type; empty multi_select and file stay []', () => {
    const types: ColumnType[] = ['text', 'number', 'currency', 'date', 'datetime', 'checkbox', 'multi_select', 'member', 'link', 'file', 'status'];
    const meta = metaOf(types.map((t) => col(t, t)));
    const nulls = Object.fromEntries(types.map((t) => [phys(meta, t), null]));
    const dto = toRowDTO(meta, baseRec(nulls), accessOf(meta));
    expect(dto.values).toEqual(Object.fromEntries(types.map((t) => [t, null])));
    const empty = toRowDTO(meta, baseRec({ ...nulls, [phys(meta, 'multi_select')]: [], [phys(meta, 'file')]: [] }), accessOf(meta));
    expect(empty.values).toMatchObject({ multi_select: [], file: [] });
  });

  test('a link title is null when no map is given or the map lacks the id', () => {
    const meta = metaOf([col('l', 'link')]);
    const rec = baseRec({ [phys(meta, 'l')]: LINK_ID });
    expect(toRowDTO(meta, rec, accessOf(meta)).values.l).toEqual({ id: LINK_ID, title: null });
    expect(toRowDTO(meta, rec, accessOf(meta), new Map()).values.l).toEqual({ id: LINK_ID, title: null });
    expect(toRowDTO(meta, rec, accessOf(meta), new Map([[`${LINK_TABLE}:${LINK_ID}`, null]])).values.l).toEqual({ id: LINK_ID, title: null });
  });

  test('system columns are not in values; hidden columns are stripped; columns absent from access are stripped', () => {
    const meta = metaOf([col('name', 'text'), col('secret', 'text'), col('fresh', 'text')]);
    const access = accessOf(meta, { secret: 'hidden' });
    delete access.columns.fresh;
    const dto = toRowDTO(
      meta,
      baseRec({ [phys(meta, 'name')]: 'A', [phys(meta, 'secret')]: 'S', [phys(meta, 'fresh')]: 'F' }),
      access,
    );
    expect(dto.values).toEqual({ name: 'A' });
  });

  test('a column keyed like an Object.prototype member and absent from access is stripped (fail closed)', () => {
    const meta = metaOf([col('name', 'text'), col('constructor', 'text')]);
    const access = accessOf(meta);
    Reflect.deleteProperty(access.columns, 'constructor');
    const dto = toRowDTO(meta, baseRec({ [phys(meta, 'name')]: 'A', [phys(meta, 'constructor')]: 'C' }), access);
    expect(dto.values).toEqual({ name: 'A' });
  });

  test('a UI-hidden column (ColumnDTO.hidden) is still returned: only access levels strip values', () => {
    const meta = metaOf([col('name', 'text', { hidden: true })]);
    expect(toRowDTO(meta, baseRec({ [phys(meta, 'name')]: 'A' }), accessOf(meta)).values).toEqual({ name: 'A' });
  });

  test('a deleted column is absent even when its physical column is still selected', () => {
    const gone = col('gone', 'text', { deletedAt: '2026-09-27T00:00:00.000Z' });
    const meta = metaOf([col('name', 'text'), gone]);
    // defensive: also absent when a stale map still carries it
    meta.columnsByKey.set('gone', gone);
    const dto = toRowDTO(meta, baseRec({ [phys(meta, 'name')]: 'A', [gone.physicalName]: 'old' }), accessOf(meta, { gone: 'edit' }));
    expect(dto.values).toEqual({ name: 'A' });
  });

  test('a column missing from the record reads as null', () => {
    const meta = metaOf([col('name', 'text')]);
    expect(toRowDTO(meta, baseRec(), accessOf(meta)).values).toEqual({ name: null });
  });

  test('jsonb file cells given as a JSON string are parsed', () => {
    const meta = metaOf([col('f', 'file')]);
    const file = [{ path: 'p', name: 'n', size: 1, mime: 'text/plain' }];
    expect(toRowDTO(meta, baseRec({ [phys(meta, 'f')]: JSON.stringify(file) }), accessOf(meta)).values.f).toEqual(file);
  });

  test('photo_checklist cells are a JSON object (parsed from text too); a file cell must still be an array', () => {
    const meta = metaOf([col('c', 'photo_checklist'), col('f', 'file')]);
    const value = { shots: { bumper: { photos: [{ path: 'p', name: 'n.jpg', size: 1, mime: 'image/jpeg' }] } }, groups: { front: { verdict: 'ok' } } };
    expect(toRowDTO(meta, baseRec({ [phys(meta, 'c')]: value }), accessOf(meta)).values.c).toEqual(value);
    expect(toRowDTO(meta, baseRec({ [phys(meta, 'c')]: JSON.stringify(value) }), accessOf(meta)).values.c).toEqual(value);
    expect(() => toRowDTO(meta, baseRec({ [phys(meta, 'c')]: [1] }), accessOf(meta))).toThrow(/unexpected value/);
    expect(() => toRowDTO(meta, baseRec({ [phys(meta, 'f')]: value }), accessOf(meta))).toThrow(/unexpected value/);
  });

  test('location cells are a JSON object (parsed from text too), never a list', () => {
    const meta = metaOf([col('p', 'location')]);
    const value = { lat: 12.9716, lng: 77.5946, accuracy: 14.6, captured_at: '2026-10-12T00:00:00.000Z' };
    expect(toRowDTO(meta, baseRec({ [phys(meta, 'p')]: value }), accessOf(meta)).values.p).toEqual(value);
    expect(toRowDTO(meta, baseRec({ [phys(meta, 'p')]: JSON.stringify(value) }), accessOf(meta)).values.p).toEqual(value);
    expect(() => toRowDTO(meta, baseRec({ [phys(meta, 'p')]: [value] }), accessOf(meta))).toThrow(/unexpected value/);
  });

  test('date and datetime read back exactly with Date inputs, independent of TZ', () => {
    const meta = metaOf([col('d', 'date'), col('dt', 'datetime')]);
    for (const tz of [process.env.TZ ?? 'UTC', 'UTC', 'Asia/Kolkata', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
      withTZ(tz, () => {
        // the pg default parser for `date` builds a local-midnight Date (new Date(y, m, d)); timestamptz is an instant
        const rec = baseRec({ [phys(meta, 'd')]: new Date(2026, 8, 27), [phys(meta, 'dt')]: new Date('2026-09-27T00:30:00Z') });
        expect(toRowDTO(meta, rec, accessOf(meta)).values).toEqual({ d: '2026-09-27', dt: '2026-09-27T00:30:00.000Z' });
        const str = baseRec({ [phys(meta, 'd')]: '2026-09-27', [phys(meta, 'dt')]: '2026-09-27T00:30:00Z' });
        expect(toRowDTO(meta, str, accessOf(meta)).values).toEqual({ d: '2026-09-27', dt: '2026-09-27T00:30:00.000Z' });
      });
    }
  });

  test('datetime text in Postgres output format (space, short offset, microseconds) becomes ISO with ms and Z', () => {
    const meta = metaOf([col('dt', 'datetime')]);
    const read = (v: string): unknown => toRowDTO(meta, baseRec({ [phys(meta, 'dt')]: v }), accessOf(meta)).values.dt;
    expect(read('2026-09-27 00:30:00+00')).toBe('2026-09-27T00:30:00.000Z');
    expect(read('2026-09-27 06:00:00.123456+05:30')).toBe('2026-09-27T00:30:00.123Z');
  });
});

describe('[rows] ruleIssues from _rule_issues (Track R Task 47)', () => {
  const issue = { kind: 'calc', key: 'a', code: 'missing_input', message: 'm', at: '2026-01-01T00:00:00.000Z' };
  const chk = { kind: 'check', key: 'chk', code: 'check_failed', message: 'c', severity: 'warn', at: '2026-01-01T00:00:00.000Z' };
  test('reads the issues of a row; a null, a missing column or garbage gives []', () => {
    const meta = metaOf([col('a', 'number')]);
    const access = accessOf(meta);
    expect(toRowDTO(meta, baseRec({ _rule_issues: [issue] }), access).ruleIssues).toEqual([issue]);
    expect(toRowDTO(meta, baseRec(), access).ruleIssues).toEqual([]);
    expect(toRowDTO(meta, baseRec({ _rule_issues: null }), access).ruleIssues).toEqual([]);
    expect(toRowDTO(meta, baseRec({ _rule_issues: [{ nope: 1 }] }), access).ruleIssues).toEqual([]);
  });
  const withChecks = (meta: TableMeta, checks: unknown[]): TableMeta => ({ ...meta, table: { ...meta.table, checks } as never });
  const check = { key: 'chk', label: 'c', expression: { var: 'a' }, severity: 'warn', message: 'c', columns: ['a', 'secret'] };
  test('an issue of a calculated column the reader cannot see is left out', () => {
    const meta = metaOf([col('a', 'number')]);
    const access = accessOf(meta, { a: 'hidden' });
    expect(toRowDTO(meta, baseRec({ _rule_issues: [issue] }), access).ruleIssues).toEqual([]);
  });
  test('a check issue shows only when every column the check reads is visible; a check no longer defined is left out', () => {
    const meta = withChecks(metaOf([col('a', 'number'), col('secret', 'number')]), [check]);
    expect(toRowDTO(meta, baseRec({ _rule_issues: [chk] }), accessOf(meta)).ruleIssues).toEqual([chk]);
    expect(toRowDTO(meta, baseRec({ _rule_issues: [chk] }), accessOf(meta, { secret: 'hidden' })).ruleIssues).toEqual([]);
    expect(toRowDTO(metaOf([col('a', 'number')]), baseRec({ _rule_issues: [chk] }), accessOf(metaOf([col('a', 'number')]))).ruleIssues).toEqual([]);
  });
  test('a calc issue is left out when a column the calc maps or dates by is hidden', () => {
    const calc = { rule: 'r', pin: null, inputs: { x: { column: 'secret' } }, asOf: { column: 'when' } };
    const meta = metaOf([col('a', 'number', { calc: calc as never }), col('secret', 'number'), col('when', 'date')]);
    expect(toRowDTO(meta, baseRec({ _rule_issues: [issue] }), accessOf(meta)).ruleIssues).toEqual([issue]);
    expect(toRowDTO(meta, baseRec({ _rule_issues: [issue] }), accessOf(meta, { secret: 'hidden' })).ruleIssues).toEqual([]);
    expect(toRowDTO(meta, baseRec({ _rule_issues: [issue] }), accessOf(meta, { when: 'hidden' })).ruleIssues).toEqual([]);
  });
});

describe('[security] [access] toRowDTO masks (CE-A3)', () => {
  const meta = metaOf([col('phone', 'phone'), col('amount', 'number'), col('note', 'text'), col('when', 'date')]);
  const hide = (keys: string[]) => accessOf(meta, Object.fromEntries(keys.map((k) => [k, 'hidden' as AccessLevel])));
  const rec = baseRec({ phone: '9000000008', amount: '1234567.5', note: 'hello', when: '2026-09-27' });

  test('without masks a hidden column is absent (a path that did not opt in stays closed)', () => {
    const dto = toRowDTO(meta, rec, hide(['phone']));
    expect(Object.hasOwn(dto.values, 'phone')).toBe(false);
    expect(dto.masked).toBeUndefined();
  });

  test('a hidden column with a mask renders the mask and is listed; other values are as before', () => {
    const dto = toRowDTO(meta, rec, hide(['phone', 'amount']), undefined, { phone: { kind: 'last', n: 4 }, amount: { kind: 'full' } });
    expect(dto.values.phone).toBe('••••••0008');
    expect(dto.values.amount).toBe('••••••••••');
    expect(dto.masked).toEqual(['phone', 'amount']);
    expect(dto.values.note).toBe('hello');
    expect(RowDTOSchema.safeParse(dto).success).toBe(true);
    expect(JSON.stringify(dto)).not.toContain('9000000008');
    expect(JSON.stringify(dto)).not.toContain('1234567');
  });

  test('a visible column ignores a mask; a column that cannot be masked never renders one; null stays null', () => {
    const readable = toRowDTO(meta, rec, accessOf(meta), undefined, { phone: { kind: 'full' } });
    expect(readable.values.phone).toBe('9000000008');
    expect(readable.masked).toBeUndefined();
    const date = toRowDTO(meta, rec, hide(['when']), undefined, { when: { kind: 'full' } });
    expect(Object.hasOwn(date.values, 'when')).toBe(false);
    const empty = toRowDTO(meta, baseRec({ phone: null }), hide(['phone']), undefined, { phone: { kind: 'last', n: 4 } });
    expect(empty.values.phone).toBeNull();
    expect(empty.masked).toBeUndefined();
  });

  test('a mask key that is an inherited property name renders nothing', () => {
    const dto = toRowDTO(meta, rec, hide(['phone']), undefined, Object.create({ phone: { kind: 'full' } }));
    expect(Object.hasOwn(dto.values, 'phone')).toBe(false);
  });
});
