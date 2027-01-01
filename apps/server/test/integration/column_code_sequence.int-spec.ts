import { codeToIndex, indexToCode, uuidv7, type ColumnDTO, type RowDTO, type TableDTO } from '@wb/types';
import { codeSequenceName } from '../../src/modules/tables/ddl/physical';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { dataSchemaOf, relOf } from '../support/physical';

// MIG1-T6: the code_sequence column type (`AAAA0001` ... `AAAA9999`, then `AAAB0001`). Tags `[rows]`, `[tables]`.

jest.setTimeout(120_000);

let t: TestApp;
let ws: string;
let tbl: TableDTO;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  tbl = await makeTable(ws, 'alice', `cs_${uuidv7().slice(-8)}`, [
    { key: 'code', label: 'Code', type: 'code_sequence', options: { pattern: 'AAAA0000' } },
    colReq('text', { key: 'name' }),
  ]);
});

const codes = async (): Promise<string[]> => {
  const col = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'code'`, [tbl.id]))[0]!.physical_name;
  return (await adminSql<{ c: string }>(`select ${col} c from ${await relOf(adminSql, tbl.id)} order by row_no`)).map((r) => r.c);
};
const insert = (values: Record<string, unknown> = { name: 'x' }) => as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values });

const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
async function importReady(): Promise<{ key: string; batchId: string }> {
  expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  expect(k.status).toBe(201);
  const key = (k.body as { key: string }).key;
  const b = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId: tbl.id, source: 'legacy-a' });
  expect(b.status).toBe(201);
  return { key, batchId: (b.body as { id: string }).id };
}
const importRows = (key: string, batchId: string, rows: { id: string; values: Record<string, unknown> }[]) =>
  http().post(`${base()}/batches/${batchId}/rows`).set(bearer(key)).send({ rows });

describe('[rows] [tables] code_sequence column', () => {
  test('generates_next_code_on_insert', async () => {
    const a = await insert();
    const b = await insert();
    const c = await insert();
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
    expect([a, b, c].map((r) => (r.body as RowDTO).values.code)).toEqual(['AAAA0001', 'AAAA0002', 'AAAA0003']);
    expect(await codes()).toEqual(['AAAA0001', 'AAAA0002', 'AAAA0003']);
  });

  test('sequence_syncs_past_unordered_imports', async () => {
    const { key, batchId } = await importReady();
    const r1 = await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'a', code: 'AAAB0005' } }]);
    expect(r1.status).toBe(200);
    const r2 = await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'b', code: 'AAAA0002' } }]);
    expect(r2.status).toBe(200);
    expect(await codes()).toEqual(['AAAB0005', 'AAAA0002']);
    const next = await insert();
    expect(next.status).toBe(201);
    expect((next.body as RowDTO).values.code).toBe('AAAB0006');
    // an import is refused when its code is not a code
    const bad = await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'c', code: 'AAAA0000' } }]);
    expect(bad.status).toBe(422);
  });

  test('parallel_inserts_get_distinct_codes', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => insert({ name: `n${i}` })));
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
    const got = results.map((r) => (r.body as RowDTO).values.code as string).sort();
    expect(new Set(got).size).toBe(20);
    expect(got).toEqual(Array.from({ length: 20 }, (_, i) => `AAAA${String(i + 1).padStart(4, '0')}`));
  });

  test('value_is_read_only_after_insert', async () => {
    const created = await insert();
    const row = created.body as RowDTO;
    expect(row.values.code).toBe('AAAA0001');
    // not on insert
    const onInsert = await insert({ name: 'y', code: 'AAAA0500' });
    expect(onInsert.status).toBe(422);
    expect(onInsert.body.details.errors.code).toBe('Read-only column');
    // not on update, not even to the same value
    for (const code of ['AAAA0099', 'AAAA0001']) {
      const upd = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { code }, expectedVersion: row.version });
      expect(upd.status).toBe(422);
      expect(upd.body.details.errors.code).toBe('Read-only column');
    }
    // other columns still update, and the code stays
    const ok = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'renamed' }, expectedVersion: row.version });
    expect(ok.status).toBe(200);
    expect((ok.body as RowDTO).values.code).toBe('AAAA0001');
    expect(await codes()).toEqual(['AAAA0001']);
  });

  // ---- review round: parity, sync, races, uniqueness, exhaustion, column lifecycle ----
  const codeColumn = async (): Promise<ColumnDTO> => (await as('alice').get(`/v1/tables/${tbl.id}`)).body.columns.find((c: ColumnDTO) => c.key === 'code') as ColumnDTO;
  const seqRel = async (): Promise<string> => `"${dataSchemaOf(ws)}"."${codeSequenceName((await codeColumn()).id)}"`;
  const lastValue = async (): Promise<number> => Number((await adminSql<{ v: string | null }>(`select last_value::text v from ${await seqRel()}`))[0]!.v);
  const maxIdx = async (): Promise<number> => Math.max(0, ...(await codes()).map((c) => codeToIndex(c)));

  test('sql_matches_ts_at_boundaries', async () => {
    const edge = ['AAAA0001', 'AAAA9999', 'AAAB0001', 'AAAZ9999', 'AABA0001', 'ZZZZ9999'];
    for (const code of edge) {
      const idx = codeToIndex(code);
      expect(Number((await adminSql<{ i: string }>(`select private.code_seq_index($1)::text i`, [code]))[0]!.i)).toBe(idx);
      // the generator: a sequence parked just before idx hands out exactly this code
      const name = `public.tmp_cs_${uuidv7().replace(/-/g, '').slice(-12)}`;
      await adminSql(`create sequence ${name}`);
      try {
        await adminSql(`select setval('${name}', $1, false)`, [idx]);
        expect((await adminSql<{ c: string }>(`select private.code_seq_next('${name}'::regclass, 'AAAA0000') c`))[0]!.c).toBe(indexToCode(idx));
      } finally {
        await adminSql(`drop sequence ${name}`);
      }
    }
  });

  test('sync_never_moves_backward_and_lower_code_after_higher', async () => {
    for (let i = 0; i < 3; i++) expect((await insert()).status).toBe(201); // AAAA0001..3
    const { key, batchId } = await importReady();
    expect((await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'hi', code: 'AAAB0005' } }])).status).toBe(200);
    const after = await lastValue();
    expect(after).toBe(codeToIndex('AAAB0005'));
    // a lower code imported afterwards, and a lower code in the same batch as a higher one, never pull the sequence back
    expect((await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'lo', code: 'AAAA0042' } }])).status).toBe(200);
    expect(await lastValue()).toBe(after);
    expect((await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'p', code: 'AAAC0001' } }, { id: uuidv7(), values: { name: 'q', code: 'AAAA0043' } }])).status).toBe(200);
    expect(await lastValue()).toBe(codeToIndex('AAAC0001'));
    expect(((await insert()).body as RowDTO).values.code).toBe('AAAC0002');
  });

  test('sync_on_empty_column_and_import_without_codes_leave_the_sequence_alone', async () => {
    await adminSql(`select private.code_seq_sync($1::uuid, array[]::uuid[])`, [tbl.id]);
    expect((await insert()).status).toBe(201);
    const before = await lastValue();
    const { key, batchId } = await importReady();
    // the column is not-null with a default, so an import row with no code gets a generated one; nothing to sync
    expect((await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'plain' } }])).status).toBe(200);
    expect(await lastValue()).toBe(before + 1);
    expect(await codes()).toEqual(['AAAA0001', 'AAAA0002']);
  });

  test('duplicate_imported_code_is_refused_not_a_500', async () => {
    const { key, batchId } = await importReady();
    expect((await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'a', code: 'AAAA0007' } }])).status).toBe(200);
    const dup = await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'b', code: 'AAAA0007' } }]);
    expect([409, 422]).toContain(dup.status);
    expect(await codes()).toEqual(['AAAA0007']);
    // a generated code that lands on an existing imported one fails loud too (never a silent duplicate)
    await adminSql(`select setval('${await seqRel()}', $1)`, [codeToIndex('AAAA0006')]);
    const clash = await insert();
    expect([409, 422]).toContain(clash.status);
    expect(await codes()).toEqual(['AAAA0007']);
  });

  test('parallel_inserts_racing_an_import_give_no_duplicates_and_no_backward_move', async () => {
    const { key, batchId } = await importReady();
    const imported = Array.from({ length: 5 }, (_, i) => ({ id: uuidv7(), values: { name: `i${i}`, code: indexToCode(codeToIndex('AAAA0100') + i * 7) } }));
    const [imp, ...ins] = await Promise.all([importRows(key, batchId, imported), ...Array.from({ length: 15 }, (_, i) => insert({ name: `n${i}` }))]);
    expect(imp!.status).toBe(200);
    for (const r of ins) expect([201, 409, 422]).toContain(r.status); // a generated code may land on an imported one: refused, never duplicated
    const all = await codes();
    expect(new Set(all).size).toBe(all.length);
    const top = await maxIdx();
    expect(await lastValue()).toBeGreaterThanOrEqual(top);
    const next = await insert();
    expect(next.status).toBe(201);
    expect(codeToIndex((next.body as RowDTO).values.code as string)).toBeGreaterThan(top);
  });

  test('the_column_is_implicitly_unique', async () => {
    const col = await codeColumn();
    expect(col.unique).toBe(true);
    const idx = await adminSql<{ n: string }>(`select count(*)::text n from pg_indexes where schemaname = $1 and indexdef ilike '%unique%' and indexdef ilike $2`, [dataSchemaOf(ws), `%${(await adminSql<{ p: string }>(`select physical_name p from public.data_columns where id = $1`, [col.id]))[0]!.p}%`]);
    expect(Number(idx[0]!.n)).toBeGreaterThanOrEqual(1);
  });

  test('exhausted_sequence_is_a_conflict_not_a_500', async () => {
    await adminSql(`select setval('${await seqRel()}', $1)`, [codeToIndex('ZZZZ9999')]);
    const r = await insert();
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('code_sequence_exhausted');
  });

  test('rename_keeps_generating_and_drop_leaves_the_table_usable', async () => {
    expect((await insert()).status).toBe(201);
    const col = await codeColumn();
    const ren = await as('alice').post(`/v1/columns/${col.id}/rename`).send({ key: 'ticket' });
    expect(ren.status).toBe(200);
    const next = await insert();
    expect(next.status).toBe(201);
    expect((next.body as RowDTO).values.ticket).toBe('AAAA0002');
    const del = await as('alice').delete(`/v1/columns/${col.id}`);
    expect(del.status).toBe(204);
    const after = await insert({ name: 'after-drop' });
    expect(after.status).toBe(201);
    expect((after.body as RowDTO).values.ticket).toBeUndefined();
    // an import into a table whose code column is gone still works and needs no sync
    const { key, batchId } = await importReady();
    expect((await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'late' } }])).status).toBe(200);
  });

  test('unsupported_pattern_is_refused_on_create', async () => {
    const bad = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'other', label: 'Other', type: 'code_sequence', options: { pattern: 'BBBB0000' } });
    expect([400, 422]).toContain(bad.status);
    const wrongType = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'other2', label: 'Other', type: 'text', options: { pattern: 'AAAA0000' } });
    expect([400, 422]).toContain(wrongType.status);
  });

  test('adding_a_code_column_to_a_table_with_rows_backfills_distinct_codes', async () => {
    expect((await insert()).status).toBe(201);
    expect((await insert()).status).toBe(201);
    const add = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'second', label: 'Second', type: 'code_sequence', options: { pattern: 'AAAA0000' } });
    expect(add.status).toBe(201);
    const rows = (await as('alice').get(`/v1/tables/${tbl.id}/rows`)).body.rows as RowDTO[];
    expect(rows.map((r) => r.values.second as string).sort()).toEqual(['AAAA0001', 'AAAA0002']);
  });

  // ---- coordinator review of #567 ----
  test('required_is_refused_on_add_and_on_set_and_inserts_keep_working', async () => {
    const add = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'second', label: 'Second', type: 'code_sequence', required: true, options: { pattern: 'AAAA0000' } });
    expect([400, 422]).toContain(add.status);
    const col = await codeColumn();
    const set = await as('alice').put(`/v1/columns/${col.id}/required`).send({ value: true });
    expect([400, 422]).toContain(set.status);
    expect(JSON.stringify(set.body)).toContain('code_sequence');
    const ins = await insert();
    expect(ins.status).toBe(201);
    expect((ins.body as RowDTO).values.code).toBe('AAAA0001');
  });

  test('required_flag_stored_by_hand_does_not_block_inserts', async () => {
    // defense in depth: even a column that somehow carries required = true takes generated codes
    const col = await codeColumn();
    await adminSql(`update public.data_columns set required = true where id = $1`, [col.id]);
    const ins = await insert();
    expect(ins.status).toBe(201);
  });

  test('blank_code_is_refused_on_insert_and_update_paths', async () => {
    const { key, batchId } = await importReady();
    for (const code of ['', '   ', null]) {
      const r = await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'b', code } }]);
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body)).toContain('Expected a code like AAAA0001');
    }
    const id = uuidv7();
    expect((await importRows(key, batchId, [{ id, values: { name: 'ok', code: 'AAAA0003' } }])).status).toBe(200);
    for (const code of ['', ' ']) {
      const r = await importRows(key, batchId, [{ id, values: { name: 'ok', code } }]);
      expect(r.status).toBe(422);
    }
    expect(await codes()).toEqual(['AAAA0003']);
  });

  test('migration_upsert_by_id_may_rewrite_a_stored_code_and_the_sequence_follows', async () => {
    const { key, batchId } = await importReady();
    const id = uuidv7();
    expect((await importRows(key, batchId, [{ id, values: { name: 'a', code: 'AAAA0005' } }])).status).toBe(200);
    expect((await importRows(key, batchId, [{ id, values: { name: 'a', code: 'AAAA0009' } }])).status).toBe(200);
    expect(await codes()).toEqual(['AAAA0009']);
    expect(((await insert()).body as RowDTO).values.code).toBe('AAAA0010');
  });

  test('sync_follows_a_renamed_column', async () => {
    const col = await codeColumn();
    expect((await as('alice').post(`/v1/columns/${col.id}/rename`).send({ key: 'ticket' })).status).toBe(200);
    const { key, batchId } = await importReady();
    expect((await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'a', ticket: 'AAAB0003' } }])).status).toBe(200);
    expect(((await insert()).body as RowDTO).values.ticket).toBe('AAAB0004');
  });

  test('type_change_to_and_from_code_sequence_is_refused', async () => {
    const col = await codeColumn();
    const out = await as('alice').post(`/v1/columns/${col.id}/change-type`).send({ type: 'text', dryRun: false });
    expect(out.status).toBeGreaterThanOrEqual(400);
    expect(out.status).toBeLessThan(500);
    const name = (await as('alice').get(`/v1/tables/${tbl.id}`)).body.columns.find((c: ColumnDTO) => c.key === 'name') as ColumnDTO;
    const into = await as('alice').post(`/v1/columns/${name.id}/change-type`).send({ type: 'code_sequence', options: { pattern: 'AAAA0000' }, dryRun: false });
    expect(into.status).toBeGreaterThanOrEqual(400);
    expect(into.status).toBeLessThan(500);
  });

  test('sync_waiting_on_an_open_inserter_times_out_with_a_retryable_conflict', async () => {
    const held = await adminClient();
    try {
      await held.query('begin');
      // an open transaction that generated a code holds the shared key to its end
      await held.query(`select private.code_seq_next('${await seqRel()}'::regclass, 'AAAA0000')`);
      const { key, batchId } = await importReady();
      const r = await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'a', code: 'AAAA0050' } }]);
      expect(r.status).toBe(409);
      expect(JSON.stringify(r.body)).toContain('lock_contention');
      expect(await codes()).toEqual([]);
      await held.query('rollback');
      const again = await importRows(key, batchId, [{ id: uuidv7(), values: { name: 'a', code: 'AAAA0050' } }]);
      expect(again.status).toBe(200);
    } finally {
      await held.query('rollback').catch(() => undefined);
      held.release();
    }
  });
});
