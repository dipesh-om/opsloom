import { encodeFilters, type RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

// CE-O4: the location column (lat, lng, accuracy, captured_at). Tag `[rows]`. Stored as jsonb; the server is the authority on range,
// shape and normalisation (coordinates to 7 decimals, time to UTC), whatever the browser sent.

jest.setTimeout(60_000);

let t: TestApp;
let tableId: string;
const FIX = { lat: 12.97159871234, lng: 77.5945627, accuracy: 14.64, captured_at: '2026-10-12T05:30:00+05:30' };

beforeAll(async () => {
  t = await createTestApp();
  const ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
  tableId = (await makeTable(ws, 'bob', 'visits', [colReq('text', { key: 'name' }), colReq('location', { key: 'spot' }), colReq('location', { key: 'must', required: true })])).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const create = (values: Record<string, unknown>) => as('bob').post(`/v1/tables/${tableId}/rows`).send({ values });
const patch = (row: RowDTO, values: Record<string, unknown>) => as('bob').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values, expectedVersion: row.version });
const OK_MUST = { must: { lat: 1, lng: 2, accuracy: null, captured_at: '2026-10-12T00:00:00Z' } };

describe('[rows] location column', () => {
  test('a fix is stored normalised and reads back the same', async () => {
    const r = await create({ name: 'a', spot: FIX, ...OK_MUST });
    expect(r.status).toBe(201);
    expect((r.body as RowDTO).values.spot).toEqual({ lat: 12.9715987, lng: 77.5945627, accuracy: 14.6, captured_at: '2026-10-12T00:00:00.000Z' });
    const got = await as('bob').get(`/v1/tables/${tableId}/rows/${(r.body as RowDTO).id}`);
    expect((got.body as { row: RowDTO }).row.values.spot).toEqual((r.body as RowDTO).values.spot);
  });

  test('a hand-typed position has accuracy null', async () => {
    const r = await create({ name: 'hand', spot: { lat: -33.8688, lng: 151.2093, captured_at: '2026-10-12T00:00:00Z' }, ...OK_MUST });
    expect((r.body as RowDTO).values.spot).toMatchObject({ lat: -33.8688, lng: 151.2093, accuracy: null });
  });

  test('[security] out-of-range, malformed, unknown-field and wrong-shape values are refused with the column named', async () => {
    for (const where of [
      { ...FIX, lat: 91 }, { ...FIX, lng: -181 }, { ...FIX, lat: '12.9' }, { ...FIX, accuracy: -1 }, { ...FIX, captured_at: 'today' },
      { ...FIX, altitude: 3 }, '12.9,77.5', [FIX], 42,
    ]) {
      const r = await create({ name: 'bad', spot: where, ...OK_MUST });
      expect([JSON.stringify(where), r.status, r.body.code]).toEqual([JSON.stringify(where), 422, 'invalid_values']);
      expect(JSON.stringify(r.body)).toContain('spot');
    }
  });

  test('an update replaces the fix, and null clears it', async () => {
    const row = (await create({ name: 'u', spot: FIX, ...OK_MUST })).body as RowDTO;
    const moved = await patch(row, { spot: { lat: 1, lng: 2, accuracy: 3, captured_at: '2026-10-13T00:00:00Z' } });
    expect(moved.status).toBe(200);
    expect((moved.body as RowDTO).values.spot).toEqual({ lat: 1, lng: 2, accuracy: 3, captured_at: '2026-10-13T00:00:00.000Z' });
    const cleared = await patch(moved.body as RowDTO, { spot: null });
    expect((cleared.body as RowDTO).values.spot).toBeNull();
  });

  test('a required location column refuses a missing or null value', async () => {
    expect((await create({ name: 'none' })).status).toBe(422);
    expect((await create({ name: 'null', must: null })).status).toBe(422);
  });

  test('only is_empty / is_not_empty filter a location column; others are invalid_filter', async () => {
    await create({ name: 'has', spot: FIX, ...OK_MUST });
    await create({ name: 'hasnot', ...OK_MUST });
    const names = async (op: string) =>
      ((await as('bob').get(`/v1/tables/${tableId}/rows`).query({ filters: encodeFilters([{ column: 'spot', op: op as never }, { column: 'name', op: 'in', value: ['has', 'hasnot'] }]) })).body.rows as RowDTO[]).map((r) => r.values.name);
    expect(await names('is_not_empty')).toEqual(['has']);
    expect(await names('is_empty')).toEqual(['hasnot']);
    const bad = await as('bob').get(`/v1/tables/${tableId}/rows`).query({ filters: encodeFilters([{ column: 'spot', op: 'eq', value: 'x' } as never]) });
    expect([bad.status, bad.body.code]).toEqual([422, 'invalid_filter']);
  });

  test('a default value is refused (a position is taken per row)', async () => {
    const r = await as('bob').post(`/v1/tables/${tableId}/columns`).send({ key: 'dflt', label: 'D', type: 'location', defaultValue: FIX });
    expect(r.status).toBe(422);
  });

  test('[security] a capture time in the future or on a day that does not exist is refused with the column named', async () => {
    for (const captured_at of ['9999-12-31T00:00:00Z', '2026-02-30T00:00:00Z']) {
      const r = await create({ name: 'bad time', spot: { ...FIX, captured_at }, ...OK_MUST });
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body)).toContain('spot');
    }
  });
});
