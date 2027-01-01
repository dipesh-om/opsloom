import type { Actor } from '../../common/request-context';
import { authorizeRowFile, isAuthorizedBlob } from './authorized-blob';
import type { RowFileReader } from './row-file-cells';

const WS = '11111111-1111-4111-8111-111111111111';
const TABLE = '33333333-3333-4333-8333-333333333333';
const ROW = '55555555-5555-4555-8555-555555555555';
const OTHER_ROW = '66666666-6666-4666-8666-666666666666';
const COL = '77777777-7777-4777-8777-777777777777';
const OBJ = '01a1392f-fea9-7bc7-85f9-46158bc40682-odo.jpg';
const PATH = `${WS}/${TABLE}/${ROW}/${OBJ}`;
const actor = { kind: 'user', id: 'u1' } as unknown as Actor;

interface Rec {
  path: string;
  table_id: string;
  row_id: string;
  column_id: string;
}
/** A transaction whose `row_file_uploads` holds exactly `records`. */
function fakeTx(records: Rec[]) {
  const f: [string, unknown][] = [];
  const chain = {
    where: (col: string, _op: string, val: unknown) => (f.push([col, val]), chain),
    executeTakeFirst: async () => {
      const q = Object.fromEntries(f.splice(0));
      return records.find((r) => r.path === q.path && r.table_id === q.table_id && r.row_id === q.row_id && WS === q.workspace_id);
    },
  };
  return { selectFrom: () => ({ select: () => chain }) } as never;
}
/** A reader that holds `cell` for column COL when `visible`. */
const reader = (cell: unknown, visible = true): RowFileReader & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, heldCell: async (_tx, _a, _w, _r, columnId) => (calls.push(columnId), visible && columnId === COL ? { value: cell } : null) };
};

describe('[integrations] authorizeRowFile', () => {
  const rec: Rec = { path: PATH, table_id: TABLE, row_id: ROW, column_id: COL };
  const ref = { tableId: TABLE, rowId: ROW };
  const held = [{ path: PATH, name: 'odo.jpg', size: 1, mime: 'image/jpeg' }];

  test('mints a blob for a photo the stored cell holds, in a column the caller can read; the blob is frozen and recognised', async () => {
    const r = reader(held);
    const b = await authorizeRowFile(fakeTx([rec]), r, actor, WS, ref, PATH);
    expect(b).toEqual({ bucket: 'table-files', path: PATH });
    expect(isAuthorizedBlob(b)).toBe(true);
    expect(Object.isFrozen(b)).toBe(true);
    expect(r.calls).toEqual([COL]);
  });

  test('a photo checklist cell counts too', async () => {
    const cell = { shots: { front: { photos: held } } };
    await expect(authorizeRowFile(fakeTx([rec]), reader(cell), actor, WS, ref, PATH)).resolves.toBeDefined();
  });

  test('a copy or a look-alike is not an authorised blob', async () => {
    const b = await authorizeRowFile(fakeTx([rec]), reader(held), actor, WS, ref, PATH);
    expect(isAuthorizedBlob({ ...b })).toBe(false);
    expect(isAuthorizedBlob(JSON.parse(JSON.stringify(b)))).toBe(false);
    expect(isAuthorizedBlob(null)).toBe(false);
    expect(isAuthorizedBlob('x')).toBe(false);
  });

  test.each([
    ['no row (a call not bound to a row)', undefined, PATH],
    ['a path from another row of the same table', ref, `${WS}/${TABLE}/${OTHER_ROW}/${OBJ}`],
    ['a path from another table', ref, `${WS}/66666666-6666-4666-8666-666666666666/${ROW}/${OBJ}`],
    ['a path from another workspace', ref, `99999999-9999-4999-8999-999999999999/${TABLE}/${ROW}/${OBJ}`],
    ['a traversal', ref, `${WS}/${TABLE}/${ROW}/../${OTHER_ROW}/${OBJ}`],
    ['an encoded traversal', ref, `${WS}/${TABLE}/${ROW}/%2e%2e%2f${OBJ}`],
    ['a path nobody uploaded', ref, `${WS}/${TABLE}/${ROW}/01a1392f-fea9-7bc7-85f9-46158bc40683-odo.jpg`],
    ['a non-string', ref, 42],
  ])('refuses %s with the same not_found', async (_n, r, path) => {
    await expect(authorizeRowFile(fakeTx([rec]), reader(held), actor, WS, r, path)).rejects.toMatchObject({ code: 'not_found', message: 'Not found' });
  });

  test('an upload record of another row does not authorise a path of this row', async () => {
    await expect(authorizeRowFile(fakeTx([{ ...rec, row_id: OTHER_ROW }]), reader(held), actor, WS, ref, PATH)).rejects.toMatchObject({ code: 'not_found' });
  });

  test.each([
    ['the column is hidden from the caller (or the row is out of their view)', reader(held, false)],
    ['the stored cell no longer holds the path (replaced or removed)', reader([{ path: `${WS}/${TABLE}/${ROW}/01a1392f-fea9-7bc7-85f9-46158bc40684-new.jpg` }])],
    ['the stored cell is empty', reader(null)],
    ['the stored cell is not a file value', reader('text')],
  ])('refuses when %s', async (_n, r) => {
    await expect(authorizeRowFile(fakeTx([rec]), r, actor, WS, ref, PATH)).rejects.toMatchObject({ code: 'not_found', message: 'Not found' });
  });

  test('the column is the one the upload record names, never one the caller picks', async () => {
    const r = reader(held);
    await expect(authorizeRowFile(fakeTx([{ ...rec, column_id: '88888888-8888-4888-8888-888888888888' }]), r, actor, WS, ref, PATH)).rejects.toMatchObject({ code: 'not_found' });
    expect(r.calls).toEqual(['88888888-8888-4888-8888-888888888888']);
  });
});
