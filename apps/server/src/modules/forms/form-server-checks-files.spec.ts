import type { FormDefinition, TableMeta } from '@wb/types';
import { buildServerChecks, type ServerCheckDeps } from './form-server-checks';

const WS = '11111111-1111-4111-8111-111111111111';
const TABLE = '22222222-2222-4222-8222-222222222222';
const COL = '33333333-3333-4333-8333-333333333333';
const ROW = '44444444-4444-4444-8444-444444444444';

const definition = {
  sections: [
    {
      key: 's',
      fields: [
        { key: 'g', type: 'group', fields: [{ key: 'f', type: 'file', column: 'docs' }, { key: 'u', type: 'file' }] },
        { key: 'top', type: 'file', column: 'docs' },
      ],
    },
  ],
} as unknown as FormDefinition;
const table = { table: { id: TABLE }, columnsByKey: new Map([['docs', { id: COL, key: 'docs', physicalName: 'docs' }]]) } as unknown as TableMeta;

function setup(objectInfo: jest.Mock) {
  const exec = jest.fn(async () => ({ rows: [] }));
  const deps = {
    db: { withTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn({ exec }) },
    storage: { objectInfo },
  } as unknown as ServerCheckDeps;
  const ctx = { workspaceId: WS, actor: { userId: '55555555-5555-4555-8555-555555555555' } };
  const checks = buildServerChecks(null, ctx as never, { id: 'v', formId: 'f', definition }, table, {
    deps,
    root: {} as never,
    access: null,
    stored: null,
    newRowId: ROW,
  });
  return { checks };
}

describe('[forms] file checks', () => {
  test('prefetch looks up no junk group-row paths', async () => {
    const objectInfo = jest.fn(async () => null);
    const { checks } = setup(objectInfo);
    const junk = [
      { path: 'other-ws/x/y.txt' },
      { path: `${WS}/other-table/${ROW}/a.txt` },
      { path: `${WS}/${TABLE}/${ROW}/../../x.txt` },
      { path: `/${WS}/${TABLE}/${ROW}/a.txt` },
    ];
    const rows = Array.from({ length: 300 }, () => ({ f: junk, u: [{ path: `${WS}/${TABLE}/${ROW}/unbound.txt` }] }));
    await checks.prefetch({ g: rows });
    expect(objectInfo).not.toHaveBeenCalled();
  });

  test('prefetch caps the lookups for valid paths', async () => {
    const objectInfo = jest.fn(async () => null);
    const { checks } = setup(objectInfo);
    const rows = Array.from({ length: 400 }, (_, i) => ({ f: [{ path: `${WS}/${TABLE}/${ROW}/${i}.txt` }] }));
    await checks.prefetch({ g: rows });
    expect(objectInfo.mock.calls.length).toBeLessThanOrEqual(100);
    expect(objectInfo.mock.calls.length).toBeGreaterThan(0);
  });

  test('an object without a Content-Type is "File not found", not an error', async () => {
    const objectInfo = jest.fn(async () => {
      throw new Error('storage objectInfo: malformed response');
    });
    const { checks } = setup(objectInfo);
    await expect(checks.file?.([{ path: `${WS}/${TABLE}/${ROW}/a.txt`, name: 'a', size: 1, mime: 'x' }], { key: 'top', type: 'file', column: 'docs' } as never)).resolves.toBe('File not found');
  });

  test('any other storage failure still propagates', async () => {
    const objectInfo = jest.fn(async () => {
      throw new Error('boom');
    });
    const { checks } = setup(objectInfo);
    await expect(checks.file?.([{ path: `${WS}/${TABLE}/${ROW}/a.txt`, name: 'a', size: 1, mime: 'x' }], { key: 'top', type: 'file', column: 'docs' } as never)).rejects.toThrow('boom');
  });
});
