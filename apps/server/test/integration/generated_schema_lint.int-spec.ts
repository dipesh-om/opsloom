import { uuidv7 } from '@wb/types';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sequenceName } from '../../src/modules/tables/ddl/physical';
import { createTestApp, type TestApp } from '../support/app';
import { as } from '../support/http';
import { adminSql } from '../support/db';
import { colReq, dataSchemaOf, dropCreatedWorkspaces, makeTable, makeWorkspace, WRITABLE_COLUMN_TYPES } from '../support/factories';
import { lint } from '../support/generated-lint';
import { newTablePhysicalName, physicalOf } from '../support/physical';

// Spec §5.8 / §2.4: the lint runs over every table in schemas like 'data_%'; the linted table has a column of every
// writable type (Task 6), including a required, a unique and a link column.

let t: TestApp;
let ws: string;
beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice')).id;
  const target = await makeTable(ws, 'alice', 'linted_too', []);
  const linted = await makeTable(
    ws,
    'alice',
    'linted',
    WRITABLE_COLUMN_TYPES.map((type) =>
      colReq(type, {
        ...(type === 'link' ? { linkTableId: target.id } : {}),
        ...(type === 'text' ? { unique: true } : {}),
        ...(type === 'number' ? { required: true } : {}),
      }),
    ),
  );
  if (linted.columns.length !== 5 + WRITABLE_COLUMN_TYPES.length) throw new Error('linted table is missing columns');
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

describe('[data-model] generated schema lint (§5.8)', () => {
  test('every generated table has RLS, a tenant_wall policy for wb_app and owner wb_ddl', async () => expect(await lint.rlsAndOwner()).toEqual([]));
  test('no generated table grants anything to anon or authenticated; wb_app has no DELETE', async () => expect(await lint.grants()).toEqual([]));
  test('primary key is id uuid; row_no is unique; the Inflow partial unique exists', async () => expect(await lint.keys()).toEqual([]));
  test('every generated table has wb_row_before and wb_row_after', async () => expect(await lint.triggers()).toEqual([]));
  test('no generated column uses nextval or identity, except row_no from its own s_<table> sequence (Rev 7 H4)', async () =>
    expect(await lint.sequences()).toEqual([]));
  test("every data_<ws> sequence is s_<table hex> owned by that table's row_no, or D's s_wf_<workflow hex>; purging a table drops its sequence", async () => {
    expect(await lint.sequenceOwners()).toEqual([]);
    // (purgeTable is Task 9) the sequence is OWNED BY row_no, so dropping the table drops it
    const doomed = await makeTable(ws, 'alice', 'doomed', []);
    const seq = `${dataSchemaOf(ws)}.${sequenceName(doomed.id)}`;
    expect(await adminSql(`select to_regclass($1)::text r`, [seq])).toEqual([{ r: seq }]);
    await adminSql(`drop table ${dataSchemaOf(ws)}.${await physicalOf(adminSql, doomed.id)}`);
    expect(await adminSql(`select to_regclass($1)::text r`, [seq])).toEqual([{ r: null }]);
  });

  test('the lint is not vacuous: a hand-made table breaking every rule is reported by every check', async () => {
    const bad = uuidv7();
    const s = `data_lint_probe_${bad.replace(/-/g, '').slice(-12)}`; // a data_ schema owned by the superuser, in no workspace
    const phys = newTablePhysicalName('hand_made');
    const tbl = `${s}.${phys}`;
    const seq = `${s}.${sequenceName(bad)}`;
    try {
      await adminSql(`create schema ${s}`);
      await adminSql(`create sequence ${seq}`);
      await adminSql(`create sequence ${s}.rogue`);
      await adminSql(`create table ${tbl} (id bigint generated always as identity primary key, row_no bigint default nextval('${seq}'), other bigint default nextval('${s}.rogue'))`);
      await adminSql(`grant select on ${tbl} to authenticated`);
      await adminSql(`grant delete on ${tbl} to wb_app`);
      const name = `${s}.${phys}`;
      expect(await lint.rlsAndOwner()).toEqual(expect.arrayContaining([name, s]));
      expect(await lint.grants()).toEqual([name]);
      expect(await lint.keys()).toEqual([name]);
      expect(await lint.triggers()).toEqual([name]);
      expect(await lint.sequences()).toEqual(expect.arrayContaining([`${name}.id`, `${name}.other`]));
      expect(await lint.sequenceOwners()).toEqual(expect.arrayContaining([seq, `${s}.rogue`]));
    } finally {
      await adminSql(`drop schema if exists ${s} cascade`);
    }
  });

  test('strict names: relations and columns of the real fixtures all pass, and no t_<hex> or c_<hex> name exists', async () => {
    expect(await lint.relations()).toEqual([]);
    expect(await lint.columns()).toEqual([]);
    expect(await adminSql(`select 1 from information_schema.columns where table_schema like 'data\\_%' and column_name ~ '^[tc]_[0-9a-f]{32}$'`)).toEqual([]);
    expect(await adminSql(`select 1 from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname like 'data\\_%' and c.relname ~ '^t_[0-9a-f]{32}$'`)).toEqual([]);
  });

  test('strict columns: a deleted column is a d_<hex> tombstone until purged; an n_<hex> needs an active shadow', async () => {
    const wsx = (await makeWorkspace('alice')).id;
    const tbl = await makeTable(wsx, 'alice', 'strict_cols', [colReq('text', { key: 'keep' }), colReq('text', { key: 'gone' })]);
    const schema = dataSchemaOf(wsx);
    const phys = await physicalOf(adminSql, tbl.id);
    const gone = tbl.columns.find((c) => c.key === 'gone');
    const keep = tbl.columns.find((c) => c.key === 'keep');
    expect(gone && keep).toBeTruthy();
    const cols = async () => (await adminSql<{ c: string }>(`select attname::text c from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped`, [`${schema}.${phys}`])).map((r) => r.c);
    expect(await cols()).toEqual(expect.arrayContaining(['keep', 'gone']));
    expect(await lint.columns()).toEqual([]);
    expect((await as('alice').delete(`/v1/columns/${gone!.id}`)).status).toBe(204);
    const tomb = `d_${gone!.id.replace(/-/g, '')}`;
    const afterDelete = await cols();
    // the purge job may already have run; either way no key-named column of the deleted one is left
    expect(afterDelete).not.toContain('gone');
    if (afterDelete.includes(tomb)) expect(await lint.columns()).toEqual([]);
    // a shadow of the live column: reported without its trigger, accepted with it
    const shadow = `n_${keep!.id.replace(/-/g, '')}`;
    const trig = `wb_shadow_${keep!.id.replace(/-/g, '')}`;
    await adminSql(`alter table ${schema}.${phys} add column ${shadow} text`);
    expect(await lint.columns()).toEqual([`${schema}.${phys}.${shadow}`]);
    await adminSql(`create function ${schema}.${trig}() returns trigger language plpgsql as 'begin return new; end'`);
    await adminSql(`create trigger ${trig} before insert on ${schema}.${phys} for each row execute function ${schema}.${trig}()`);
    expect(await lint.columns()).toEqual([]);
    await adminSql(`drop trigger ${trig} on ${schema}.${phys}`);
    await adminSql(`alter table ${schema}.${phys} drop column ${shadow}`);
    expect(await lint.columns()).toEqual([]);
  });

  test('strict names are not vacuous: t_/c_ relations and columns, a stray d_ or n_ column, a stray index and a catalogue-less table are reported', async () => {
    const bad = uuidv7();
    const s = `data_lint_strict_${bad.replace(/-/g, '').slice(-12)}`;
    const hex = bad.replace(/-/g, '');
    try {
      await adminSql(`create schema ${s}`);
      await adminSql(`create table ${s}.t_${hex} (id uuid, c_${hex} text, d_${hex} text, n_${hex} text, other text)`);
      await adminSql(`create index odd_name on ${s}.t_${hex} (id)`);
      await adminSql(`create sequence ${s}.s_${hex}`);
      const rel = await lint.relations();
      expect(rel).toEqual(expect.arrayContaining([`${s}.t_${hex}`, `${s}.odd_name`]));
      expect(rel).not.toContain(`${s}.s_${hex}`);
      expect(await lint.columns()).toEqual(
        [`c_${hex}`, `d_${hex}`, `n_${hex}`, 'other'].map((c) => `${s}.t_${hex}.${c}`).sort(),
      );
    } finally {
      await adminSql(`drop schema if exists ${s} cascade`);
    }
  });

  test('the lint is keyed by the STORED physical_name: a catalogue table is found by its key, and a table the catalogue does not know is reported', async () => {
    const fixtureWs = (await makeWorkspace('alice')).id;
    const tbl = await makeTable(fixtureWs, 'alice', 'stored_name', []);
    // rename the relation and the catalogue row (key and physical_name move together) to a name the id does not predict
    const other = `renamed_${uuidv7().replace(/-/g, '').slice(-12)}`;
    const schema = dataSchemaOf(fixtureWs);
    const before = await physicalOf(adminSql, tbl.id);
    await adminSql(`alter table "${schema}"."${before}" rename to "${other}"`);
    await adminSql(`update public.data_tables set key = $1, physical_name = $1 where id = $2`, [other, tbl.id]);
    const stored = await physicalOf(adminSql, tbl.id);
    expect(stored).toBe(other);
    expect(stored).not.toBe(before);
    const [{ hex }] = await adminSql<{ hex: string }>(`select replace($1::text, '-', '') hex`, [tbl.id]);
    expect(await adminSql(`select to_regclass($1)::text r`, [`${schema}.${stored}`])).toEqual([{ r: `${schema}.${stored}` }]);
    // the sequence owner check resolves the owner through data_tables (id hex -> physical_name), not through a t_<hex> template
    const owner = await adminSql<{ name: string }>(
      `select c.relname name from pg_class c join pg_depend d on d.refobjid = c.oid and d.deptype = 'a'
       join pg_class sq on sq.oid = d.objid and sq.relname = $1 where c.relkind in ('r', 'p')`,
      [`s_${hex}`],
    );
    expect(owner).toEqual([{ name: stored }]);
    expect(await lint.sequenceOwners()).toEqual([]);
    expect(await lint.sequences()).toEqual([]);
  });
});

describe('[data-model] dataSchemaOf is the single seam for the workspace schema in tests', () => {
  const root = join(__dirname, '..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
    });
  test('dataSchemaOf names the real schema of a workspace', async () => {
    const [row] = await adminSql<{ n: string }>(`select nspname n from pg_namespace where nspname = $1`, [dataSchemaOf(ws)]);
    expect(row?.n).toBe(dataSchemaOf(ws));
  });
  test('no other test file builds a `data_${...}` schema template', () => {
    const offenders = files(root)
      .filter((f) => !f.endsWith('support/physical.ts') && !f.endsWith('generated_schema_lint.int-spec.ts'))
      .filter((f) => /data_\$\{/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([]);
  });
});
