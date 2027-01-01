import { COLUMN_TYPES, type ColumnType } from '@wb/types';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COLUMN_PHYSICAL, SYSTEM_PHYSICAL, isListShape, isSearchable, isSystemType, physicalOf, takesChoices, uniqueModeOf } from './column-types';

describe('[tables] column type map (§2.3)', () => {
  test.each([
    ['text', 'text', ['btree', 'trgm']],
    ['email', 'text', ['btree', 'trgm']],
    ['url', 'text', ['btree', 'trgm']],
    ['phone', 'text', ['btree', 'trgm']],
    ['long_text', 'text', ['trgm']],
    ['number', 'numeric', ['btree']],
    ['currency', 'numeric(18,2)', ['btree']],
    ['date', 'date', ['btree']],
    ['datetime', 'timestamptz', ['btree']],
    ['checkbox', 'boolean', ['btree']],
    ['single_select', 'text', ['btree']],
    ['multi_select', 'text[]', ['gin']],
    ['member', 'uuid', ['btree']],
    ['link', 'uuid', ['btree']],
    ['file', 'jsonb', []],
    ['photo_checklist', 'jsonb', []],
    ['location', 'jsonb', []],
    ['code_sequence', 'text', ['btree', 'trgm']],
    ['status', 'text', ['btree']],
  ] as const)('%s → %s with %j', (t, pg, ix) => {
    expect(COLUMN_PHYSICAL[t].pgType).toBe(pg);
    expect(COLUMN_PHYSICAL[t].indexes).toEqual(ix);
  });

  test('every ColumnType has an entry', () => expect(Object.keys(COLUMN_PHYSICAL)).toHaveLength(25));

  test('searchable types are the text-like ones and the selects', () => {
    const searchable = (Object.keys(COLUMN_PHYSICAL) as ColumnType[]).filter((t) => COLUMN_PHYSICAL[t].searchable).sort();
    expect(searchable).toEqual(['code_sequence', 'email', 'long_text', 'multi_select', 'phone', 'single_select', 'text', 'url']);
    expect(isSearchable('text')).toBe(true);
    expect(isSearchable('status')).toBe(false);
  });

  test('system types map to the fixed columns with btree indexes', () => {
    expect(SYSTEM_PHYSICAL).toEqual({
      auto_number: 'row_no',
      created_at: 'created_at',
      updated_at: 'updated_at',
      created_by: 'created_by',
      updated_by: 'updated_by',
    });
    expect(COLUMN_PHYSICAL.auto_number.pgType).toBe('bigint');
    expect(COLUMN_PHYSICAL.created_at.pgType).toBe('timestamptz');
    expect(COLUMN_PHYSICAL.created_by.pgType).toBe('uuid');
    for (const t of Object.keys(SYSTEM_PHYSICAL) as ColumnType[]) {
      expect(isSystemType(t)).toBe(true);
      expect(COLUMN_PHYSICAL[t].indexes).toEqual(['btree']);
      expect(COLUMN_PHYSICAL[t].searchable).toBe(false);
    }
    expect(isSystemType('text')).toBe(false);
  });
});

describe('[tables] type map comes from COLUMN_TYPES', () => {
  test('COLUMN_PHYSICAL equals the registry storage for every built-in', () => {
    expect(COLUMN_TYPES.list()).toHaveLength(25);
    for (const d of COLUMN_TYPES.list()) {
      expect(COLUMN_PHYSICAL[d.type as ColumnType]).toEqual({ pgType: d.storage.pgType, indexes: d.storage.indexes, searchable: d.storage.searchable });
    }
  });

  test('system types are exactly the registry descriptors of kind system', () => {
    const system = COLUMN_TYPES.list().filter((d) => d.kind === 'system').map((d) => d.type).sort();
    expect(system).toEqual((Object.keys(SYSTEM_PHYSICAL) as string[]).sort());
    for (const d of COLUMN_TYPES.list()) expect(isSystemType(d.type as ColumnType)).toBe(d.kind === 'system');
  });

  test('a type registered later is read through physicalOf/isSearchable without a code change', () => {
    const base = COLUMN_TYPES.get('number');
    const off = COLUMN_TYPES.register({ ...base, type: 'rating_probe', storage: { ...base.storage, pgType: 'smallint', searchable: true } });
    try {
      expect(physicalOf('rating_probe')).toEqual({ pgType: 'smallint', indexes: ['btree'], searchable: true });
      expect(isSearchable('rating_probe')).toBe(true);
    } finally {
      off();
    }
    expect(() => physicalOf('rating_probe')).toThrow();
    expect(isSearchable('rating_probe')).toBe(false);
  });
});

describe('[tables] descriptor-derived rules keep the built-in behaviour', () => {
  test('unique mode: ci_trim for the text-likes, refused for checkbox/multi_select/file/status, exact otherwise', () => {
    const mode = Object.fromEntries(COLUMN_TYPES.list().filter((d) => d.kind === 'user' || d.kind === 'engine').map((d) => [d.type, uniqueModeOf(d.type)]));
    expect(mode).toEqual({
      text: 'ci_trim', long_text: 'ci_trim', email: 'ci_trim', url: 'ci_trim', phone: 'ci_trim',
      number: 'exact', currency: 'exact', date: 'exact', datetime: 'exact', single_select: 'exact', member: 'exact', link: 'exact',
      code_sequence: 'exact',
      checkbox: null, multi_select: null, file: null, photo_checklist: null, location: null, status: null, sensitive: null,
    });
  });

  test('choices (ck_<id>_opts) only for single_select, multi_select and status; not for an option facet on non-text storage', () => {
    expect(COLUMN_TYPES.list().filter((d) => takesChoices(d.type)).map((d) => d.type)).toEqual(['single_select', 'multi_select', 'status']);
    const base = COLUMN_TYPES.get('number');
    const off = COLUMN_TYPES.register({ ...base, type: 'opt_probe', facet: { supported: true, unnest: false, label: 'option' } });
    try {
      expect(takesChoices('opt_probe')).toBe(false);
    } finally {
      off();
    }
  });
});

describe('[tables] no per-type switch left in the type-map files (Rev 7 H10)', () => {
  const modules = join(__dirname, '..', '..');
  const files = ['tables/ddl/column-types.ts', 'tables/ddl/ddl-builder.ts', 'tables/ddl/constraints.ts', 'rows/row-values.ts'];
  const types = COLUMN_TYPES.list().map((d) => d.type);

  test.each(files)("%s has no case '<built-in type>' literal", (f) => {
    const src = readFileSync(join(modules, f), 'utf8');
    for (const t of types) expect(src).not.toMatch(new RegExp(`case\\s+['"]${t}['"]`));
  });

  test.each(files)('%s has no per-type table (no line names three or more built-in types)', (f) => {
    const lines = readFileSync(join(modules, f), 'utf8').split('\n');
    for (const line of lines) {
      const named = types.filter((t) => new RegExp(`['"]${t}['"]|^\\s*${t}:`).test(line));
      expect({ line, named: named.length >= 3 ? named : [] }).toEqual({ line, named: [] });
    }
  });
});

describe('[tables] required object-valued json columns', () => {
  test('a location is not a list: required means NOT NULL, with no jsonb_array_length check', () => {
    expect(isListShape('location')).toBe(false);
    expect(isListShape('file')).toBe(true);
    expect(isListShape('photo_checklist')).toBe(true);
  });
});
