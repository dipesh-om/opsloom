import type { AddColumnRequest, RowDetailDTO, RowDTO, SignedUploadDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, type WritableColumnType } from '../support/factories';
import { as } from '../support/http';
import { ensureBucket, uploadWithToken } from '../support/storage';
import { SEED, type SeedUser } from '../support/tokens';

// Task 14 (R15; Review Focus 4 TZ round-trip): data entry for every column type at API level. Tags `[rows]`.
//
// Sets TZ before `createTestApp()` (Review Focus 4): the row mapper stores `date`/`timestamptz` as raw text/ISO
// through custom `pg` type parsers (db.service.ts), so a process timezone east of UTC must not shift either one.
process.env.TZ = 'Asia/Kolkata';

jest.setTimeout(60_000);

/**
 * `CELL_CASES`'s per-case shape (exported for I to mirror in the UI suites). `valid`/`stored`/`edited`/`invalid` are
 * either a literal or a thunk of `CellCaseCtx` (only the `link` case needs one, for row ids that only exist once this
 * file's fixtures are created — everything else is a fixed literal, same as the plan's pseudocode).
 */
export interface CellCaseCtx {
  linkTarget1: string;
  linkTarget1Title: string;
  linkTarget2: string;
}
type Maybe<T> = T | ((ctx: CellCaseCtx) => T);
export interface CellCase {
  type: WritableColumnType;
  valid: Maybe<unknown>;
  stored: Maybe<unknown>;
  edited: Maybe<unknown>;
  invalid: Maybe<unknown>;
  message: string;
}
export function resolveCellCaseValue<T>(v: Maybe<T>, ctx: CellCaseCtx): T {
  return typeof v === 'function' ? (v as (ctx: CellCaseCtx) => T)(ctx) : v;
}

// Two deviations from the plan's literal CELL_CASES (validateCell's messages are frozen in @wb/types; the plan's
// values are adjusted here, never the validator):
//  - `long_text` invalid (a number): the generic type-mismatch message is `Expected ${x-wb-type}`
//    (builtins.ts `writable()`), and long_text's x-wb-type is 'long_text', not 'string' — so the real message is
//    "Expected long_text", not "Expected string".
//  - `currency` valid: the plan's `12.345` (3 decimal places) is REJECTED by validateCell's frozen precision rule
//    ("Must have at most 2 decimal places", numberSchema's default precision 2), not silently rounded to `12.35` on
//    store — there is no rounding step between validateCell and the `numeric(18,2)` column. A value already at the
//    column's precision (`12.35`) is used instead so the case is a true round-trip check.
export const CELL_CASES: CellCase[] = [
  { type: 'text', valid: 'Acme', stored: 'Acme', edited: 'Acme Ltd', invalid: 'x'.repeat(11), message: 'Must be at most 10 characters' },
  { type: 'long_text', valid: 'line 1\nline 2', stored: 'line 1\nline 2', edited: '', invalid: 5, message: 'Expected long_text' },
  { type: 'email', valid: 'a@b.co', stored: 'a@b.co', edited: 'c@d.co', invalid: 'x@', message: 'Invalid email' },
  { type: 'url', valid: 'https://x.io', stored: 'https://x.io', edited: 'http://y.io', invalid: 'ftp://x', message: 'Invalid URL' },
  { type: 'phone', valid: '+91 (90) 000-00008', stored: '+919000000008', edited: '90000 00008', invalid: '12', message: 'Invalid phone number' },
  { type: 'number', valid: '12.5', stored: 12.5, edited: 0, invalid: '١٢', message: 'Expected number' },
  { type: 'currency', valid: 12.35, stored: 12.35, edited: 1800, invalid: 1e17, message: 'Number is too large' },
  { type: 'date', valid: '2026-09-27', stored: '2026-09-27', edited: '2026-02-28', invalid: '2026-02-30', message: 'Invalid date' },
  {
    type: 'datetime',
    valid: '2026-09-27T10:00:00',
    stored: '2026-09-27T10:00:00.000Z',
    edited: '2026-09-27T10:00:00+05:30',
    invalid: 'yesterday',
    message: 'Invalid date and time',
  },
  { type: 'checkbox', valid: true, stored: true, edited: false, invalid: 'true', message: 'Expected boolean' },
  { type: 'single_select', valid: 'a', stored: 'a', edited: 'b', invalid: 'z', message: 'Pick one of the options' },
  { type: 'multi_select', valid: ['a', 'a', 'b'], stored: ['a', 'b'], edited: [], invalid: ['z'], message: 'Pick one of the options' },
  {
    type: 'member',
    valid: SEED.users.carol,
    stored: SEED.users.carol,
    edited: SEED.users.dave,
    invalid: SEED.users.zed,
    message: 'Not a member of this workspace',
  },
  {
    type: 'link',
    valid: (ctx: CellCaseCtx) => ctx.linkTarget1,
    stored: (ctx: CellCaseCtx) => ({ id: ctx.linkTarget1, title: ctx.linkTarget1Title }),
    edited: (ctx: CellCaseCtx) => ctx.linkTarget2,
    // A fresh, never-inserted uuidv7 (imported lazily below to avoid an unused-import lint hit if this case is
    // ever filtered out): resolved at test time so it differs on every run.
    invalid: () => randomUuidV7(),
    message: 'Row not found',
  },
  // Excluded from the generic `test.each` below (a real `valid`/`stored`/`edited` FileRef[] needs a real upload
  // first, not a fixed literal): its own dedicated test runs the same create/read/edit/clear/reject sequence.
  // `invalid`/`message` ARE used as-is (a path that was never uploaded under this row's own folder).
  {
    type: 'file',
    valid: '<uploaded FileRef[]>',
    stored: '<same, size/mime from storage>',
    edited: [],
    invalid: [{ path: 'elsewhere/x', name: 'x', size: 1, mime: 'text/plain' }],
    message: 'File not found',
  },
];

function randomUuidV7(): string {
  // Local, dependency-free uuidv7 (avoids importing @wb/types' generator just for one throwaway id): version/variant
  // nibbles set correctly, timestamp/random bits irrelevant for a "never exists" id.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let t: TestApp;
let tableId: string;
let fileColumnId: string;
let ctx: CellCaseCtx;

beforeAll(async () => {
  await ensureBucket('table-files', 26_214_400);
  t = await createTestApp();
  const ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member' })).id;

  const target = await makeTable(ws, 'bob', 'link_target', [colReq('text', { key: 'name' })]);
  const t1 = (await as('bob').post(`/v1/tables/${target.id}/rows`).send({ values: { name: 'T1' } })).body as RowDTO;
  const t2 = (await as('bob').post(`/v1/tables/${target.id}/rows`).send({ values: { name: 'T2' } })).body as RowDTO;
  ctx = { linkTarget1: t1.id, linkTarget1Title: t1.displayId, linkTarget2: t2.id };

  const columns: AddColumnRequest[] = [
    colReq('text', { rules: { maxLength: 10 } }),
    colReq('long_text'),
    colReq('email'),
    colReq('url'),
    colReq('phone'),
    colReq('number'),
    colReq('currency'),
    colReq('date'),
    colReq('datetime'),
    colReq('checkbox'),
    colReq('single_select'),
    colReq('multi_select'),
    colReq('member'),
    colReq('link', { linkTableId: target.id }),
    colReq('file'),
  ];
  const table = await makeTable(ws, 'bob', 'every_col_type', columns);
  tableId = table.id;
  fileColumnId = table.columns.find((c) => c.key === 'file')!.id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

async function createAs(user: SeedUser, values: Record<string, unknown>, id?: string): Promise<RowDTO> {
  const r = await as(user)
    .post(`/v1/tables/${tableId}/rows`)
    .send(id === undefined ? { values } : { id, values });
  if (r.status !== 201) throw new Error(`createAs failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as RowDTO;
}

/** Uploads `content` to a fresh signed URL for `rowId`'s `file` column, returning the resulting `SignedUploadDTO`. */
async function uploadFile(rowId: string, name: string, content: string, mime = 'text/plain'): Promise<SignedUploadDTO> {
  const u = await as('bob').post(`/v1/tables/${tableId}/files/upload-url`).send({ columnId: fileColumnId, rowId, name, size: content.length, mime });
  if (u.status !== 201) throw new Error(`uploadFile failed: ${u.status} ${JSON.stringify(u.body)}`);
  await uploadWithToken(u.body as SignedUploadDTO, content, mime);
  return u.body as SignedUploadDTO;
}
async function rawCreateAs(user: SeedUser, values: Record<string, unknown>) {
  return as(user).post(`/v1/tables/${tableId}/rows`).send({ values });
}
async function getAs(user: SeedUser, rowId: string): Promise<RowDetailDTO> {
  const r = await as(user).get(`/v1/tables/${tableId}/rows/${rowId}`);
  if (r.status !== 200) throw new Error(`getAs failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as RowDetailDTO;
}
async function patchAs(user: SeedUser, row: { id: string; version: number }, values: Record<string, unknown>): Promise<RowDTO> {
  const r = await as(user)
    .patch(`/v1/tables/${tableId}/rows/${row.id}`)
    .send({ values, expectedVersion: row.version });
  if (r.status !== 200) throw new Error(`patchAs failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as RowDTO;
}

describe('[rows] data entry for every column type', () => {
  test.each(CELL_CASES.filter((c) => c.type !== 'file'))('$type: create, read back, edit, clear, reject invalid', async (c) => {
    const valid = resolveCellCaseValue(c.valid, ctx);
    const stored = resolveCellCaseValue(c.stored, ctx);
    const edited = resolveCellCaseValue(c.edited, ctx);
    const invalid = resolveCellCaseValue(c.invalid, ctx);

    const created = await createAs('bob', { [c.type]: valid });
    expect(created.values[c.type]).toEqual(stored);

    const detail = await getAs('bob', created.id);
    expect(detail.row.values[c.type]).toEqual(stored);

    const editedRow = await patchAs('bob', created, { [c.type]: edited });
    expect(editedRow.version).toBe(2);

    const cleared = await patchAs('bob', editedRow, { [c.type]: null });
    expect(cleared.values[c.type]).toBeNull();

    const bad = await rawCreateAs('bob', { [c.type]: invalid });
    expect(bad.status).toBe(422);
    expect(bad.body.details.errors[c.type]).toBe(c.message);
  });

  // file: CELL_CASES' own `valid`/`stored`/`edited` are placeholders (a real FileRef[] needs a real upload first,
  // through Task 15's `POST /v1/tables/:id/files/upload-url` + a real upload to the local stack) — this case runs
  // the same create/read/edit/clear/reject sequence directly instead of through the generic `test.each` above.
  // `invalid`'s path (elsewhere, never under this row's folder) still matches CELL_CASES' own value/message.
  test('file: create, read back, edit, clear, reject invalid', async () => {
    const rowId = randomUuidV7();
    const first = await uploadFile(rowId, 'a.txt', 'hello');
    // Declares the wrong size/mime on purpose: the stored value must come from the uploaded object's own metadata.
    const created = await createAs('bob', { file: [{ path: first.path, name: 'a.txt', size: 999, mime: 'text/html' }] }, rowId);
    expect(created.id).toBe(rowId);
    expect(created.values.file).toEqual([{ path: first.path, name: 'a.txt', size: 5, mime: 'text/plain' }]);

    const detail = await getAs('bob', created.id);
    expect(detail.row.values.file).toEqual(created.values.file);

    const second = await uploadFile(created.id, 'b.txt', 'goodbye!');
    const editedRow = await patchAs('bob', created, { file: [{ path: second.path, name: 'b.txt', size: 1, mime: 'application/octet-stream' }] });
    expect(editedRow.version).toBe(2);
    expect(editedRow.values.file).toEqual([{ path: second.path, name: 'b.txt', size: 8, mime: 'text/plain' }]);

    const cleared = await patchAs('bob', editedRow, { file: null });
    expect(cleared.values.file).toBeNull();

    const c = CELL_CASES.find((cc) => cc.type === 'file')!;
    const bad = await rawCreateAs('bob', { file: resolveCellCaseValue(c.invalid, ctx) });
    expect(bad.status).toBe(422);
    expect(bad.body.details.errors.file).toBe(c.message);
  });

  // Pins the OTHER half of the currency deviation noted above at API level: CELL_CASES' currency `invalid` case
  // covers magnitude (1e17 → "Number is too large"), not precision, since a case has only one `invalid` value. A
  // third decimal place is rejected outright (never silently rounded) — `packages/types` already pins this at the
  // frozen-validator level (validate-cell.test.ts), this pins the same contract through the real HTTP/DB path.
  test('currency at 3 decimal places is rejected, not rounded: "Must have at most 2 decimal places"', async () => {
    const bad = await rawCreateAs('bob', { currency: 12.345 });
    expect(bad.status).toBe(422);
    expect(bad.body.details.errors.currency).toBe('Must have at most 2 decimal places');
  });

  test('system columns are read-only: writing created_at → "Read-only column"', async () => {
    const bad = await rawCreateAs('bob', { created_at: '2026-01-01T00:00:00Z' });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('invalid_values');
    expect(bad.body.details.errors.created_at).toBe('Read-only column');
  });

  test('date and datetime round-trip exactly under TZ=Asia/Kolkata', async () => {
    const created = await createAs('bob', { date: '2026-09-27', datetime: '2026-09-27T00:30:00Z' });
    const detail = await getAs('bob', created.id);
    expect(detail.row.values).toMatchObject({ date: '2026-09-27', datetime: '2026-09-27T00:30:00.000Z' });
  });
});
