import { COLUMN_TYPES, type AddColumnRequest, type ColumnType, type RowDTO, type TableDTO } from '@wb/types';
import { RATING } from '@wb/types/column-types/test-fixtures';

import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf as storedRelOf } from '../support/physical';

// Task 15f (Rev 7 H10, OCP): a column type registered in COLUMN_TYPES needs no Track A code. RATING (Track M's test
// fixture, `smallint`, btree, unique `exact`, not searchable) is registered in this file's process only (jest
// isolates the module registry per test file, so it cannot leak into other suites).
//
// Limitation (03 Track M notes): `ColumnDTOSchema.type` stays the closed built-in enum, so a registered type's
// ColumnDTO does not parse through it; nothing here parses a response with that schema.

jest.setTimeout(60_000);

const rating = (key = 'stars', over: Partial<AddColumnRequest> = {}): AddColumnRequest => ({ key, label: key, type: 'rating' as ColumnType, ...over });
const relOf = (_ws: string, tableId: string): Promise<string> => storedRelOf(adminSql, tableId);

let t: TestApp;
let ws: string;
let off: () => void;

beforeAll(async () => {
  off = COLUMN_TYPES.register(RATING);
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  off();
});

async function indexKinds(tableId: string, columnId: string): Promise<string[]> {
  const hex = columnId.replace(/-/g, '');
  const rows = await adminSql<{ n: string }>(
    `select c.relname n from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass and c.relname like $2`,
    [await relOf(ws, tableId), `ix\\_${hex}\\_%`],
  );
  return rows.map((r) => ({ b: 'btree', trgm: 'trgm', gin: 'gin' })[r.n.slice(`ix_${hex}_`.length)] ?? r.n).sort();
}

async function pgTypeOf(tableId: string, columnId: string): Promise<string | undefined> {
  return (
    await adminSql<{ t: string }>(
      `select format_type(atttypid, atttypmod) t from pg_attribute where attrelid = $1::regclass and attname = $2 and not attisdropped`,
      [await relOf(ws, tableId), await columnPhysicalOf(adminSql, columnId)],
    )
  )[0]?.t;
}

const col = (tbl: TableDTO, key: string) => tbl.columns.find((c) => c.key === key)!;

describe('[tables] a registered column type needs no A code (OCP)', () => {
  test('addColumn creates its Postgres type and index; rows validate with its validator', async () => {
    const tbl = await makeTable(ws, 'bob', 'rated', [rating()]);
    const c = col(tbl, 'stars');
    expect(c.type as string).toBe('rating');
    expect(await pgTypeOf(tbl.id, c.id)).toBe('smallint');
    expect(await indexKinds(tbl.id, c.id)).toEqual(['btree']);

    const bad = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { stars: 7 } });
    expect(bad.status).toBe(422);
    expect(bad.body.details.errors.stars).toBe('Must be 1 to 5 stars');
    const ok = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { stars: 4 } });
    expect(ok.status).toBe(201);
    expect((ok.body as RowDTO).values.stars).toBe(4);
    const stored = await adminSql<{ v: number }>(`select ${await columnPhysicalOf(adminSql, c.id)} v from ${await relOf(ws, tbl.id)}`);
    expect(stored.map((r) => r.v)).toEqual([4]);
  });

  test('addColumn with unique creates ux_<id> on (c); setUnique follows the descriptor unique mode', async () => {
    const tbl = await makeTable(ws, 'bob', 'rated_u', [rating('a', { unique: true }), rating('b')]);
    const a = col(tbl, 'a');
    const b = col(tbl, 'b');
    const defs = await adminSql<{ n: string; d: string }>(
      `select c.relname n, pg_get_indexdef(i.indexrelid) d from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass and i.indisunique`,
      [await relOf(ws, tbl.id)],
    );
    expect(defs.find((x) => x.n === `ux_${a.id.replace(/-/g, '')}`)?.d).toContain(`(${await columnPhysicalOf(adminSql, a.id)})`);
    const r = await as('bob').put(`/v1/columns/${b.id}/unique`).send({ value: true });
    expect(r.status).toBe(200);
    const bDef = (
      await adminSql<{ d: string }>(
        `select pg_get_indexdef(i.indexrelid) d from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass and c.relname = $2`,
        [await relOf(ws, tbl.id), `ux_${b.id.replace(/-/g, '')}`],
      )
    )[0];
    expect(bDef.d).toContain(`(${await columnPhysicalOf(adminSql, b.id)})`);
    expect(bDef.d).not.toContain('lower(');
  });

  test('search_text ignores a non-searchable type', async () => {
    const tbl = await makeTable(ws, 'bob', 'rated_s', [rating('stars'), { key: 'name', label: 'Name', type: 'text' }]);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { stars: 3, name: 'Acme' } });
    expect(r.status).toBe(201);
    const [row] = await adminSql<{ search_text: string }>(`select search_text from ${await relOf(ws, tbl.id)}`);
    expect(row.search_text).toBe('Acme');
  });

  test('changeColumnType from a registered type → 422 conversion_failed', async () => {
    const tbl = await makeTable(ws, 'bob', 'rated_c', [rating()]);
    const r = await as('bob').post(`/v1/columns/${col(tbl, 'stars').id}/change-type`).send({ type: 'text', dryRun: false });
    expect([r.status, r.body.code]).toEqual([422, 'conversion_failed']);
  });

  test('changeColumnType to a registered type from a built-in → 422 conversion_failed', async () => {
    const tbl = await makeTable(ws, 'bob', 'rated_d', [{ key: 'n', label: 'N', type: 'number' }]);
    const r = await as('bob').post(`/v1/columns/${col(tbl, 'n').id}/change-type`).send({ type: 'rating', dryRun: false });
    expect([r.status, r.body.code]).toEqual([422, 'conversion_failed']);
  });

  test('an unregistered type → 422 validation_failed', async () => {
    const tbl = await makeTable(ws, 'bob', 'rated_e', []);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'x', label: 'X', type: 'nope' });
    expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
  });
});

describe('[tables] the registry decides what a column type may do', () => {
  test('a registered type of kind system/engine is refused like the built-ins', async () => {
    const base = COLUMN_TYPES.get('rating');
    const offs = [
      COLUMN_TYPES.register({ ...base, type: 'sys_probe', kind: 'system' }),
      COLUMN_TYPES.register({ ...base, type: 'eng_probe', kind: 'engine' }),
    ];
    try {
      const tbl = await makeTable(ws, 'bob', 'kinds', []);
      const sys = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send({ key: 's', label: 'S', type: 'sys_probe' });
      expect([sys.status, sys.body.code]).toEqual([422, 'system_column']);
      const eng = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'e', label: 'E', type: 'eng_probe' });
      expect([eng.status, eng.body.code]).toEqual([422, 'status_column']);
    } finally {
      for (const o of offs) o();
    }
  });
});

describe('[tables] code_sequence is a built-in registered type (MIG1-T6)', () => {
  test('addColumn creates a text column with a per-column sequence default; change-type to or from it is refused', async () => {
    const tbl = await makeTable(ws, 'bob', 'coded', [{ key: 'code', label: 'Code', type: 'code_sequence', options: { pattern: 'AAAA0000' } }, { key: 'n', label: 'N', type: 'number' }]);
    const c = col(tbl, 'code');
    expect(c.type).toBe('code_sequence');
    expect(await pgTypeOf(tbl.id, c.id)).toBe('text');
    const def = await adminSql<{ d: string }>(
      `select pg_get_expr(adbin, adrelid) d from pg_attrdef where adrelid = $1::regclass and adnum = (select attnum from pg_attribute where attrelid = $1::regclass and attname = $2)`,
      [await relOf(ws, tbl.id), await columnPhysicalOf(adminSql, c.id)],
    );
    expect(def[0]?.d).toContain('code_seq_next');
    const badPattern = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'c2', label: 'C2', type: 'code_sequence', options: { pattern: 'ZZZ' } });
    expect(badPattern.status).toBe(422);
    const to = await as('bob').post(`/v1/columns/${col(tbl, 'n').id}/change-type`).send({ type: 'code_sequence', dryRun: false });
    expect([to.status, to.body.code]).toEqual([422, 'conversion_failed']);
  });
});
