import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { TableMeta } from '@wb/types';
import { BATCH_LEVEL_CODES, errorSample, InflowUpserter, keyLookupQuery, SAMPLE_MAX_BYTES, warnExceptions } from './upserter';

describe('[inflow] error sample', () => {
  test('small records pass through, scrubbed of secrets', () => {
    expect(errorSample({ a: 1, token: 'sekret-value' }, ['sekret-value'])).toEqual({ a: 1, token: '•••' });
  });
  test('a record over 2 KB becomes a string preview of at most 2 KB, even with multi-byte characters', () => {
    const s = errorSample({ text: 'é'.repeat(5000) });
    expect(typeof s).toBe('string');
    expect(Buffer.byteLength(JSON.stringify(s), 'utf8')).toBeLessThanOrEqual(SAMPLE_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(errorSample({ q: '"'.repeat(5000) })), 'utf8')).toBeLessThanOrEqual(SAMPLE_MAX_BYTES);
  });
  test('undefined source is null', () => {
    expect(errorSample(undefined)).toBeNull();
  });
});

describe('[inflow] batch-level error codes', () => {
  test('table state and transient runner or binding outages abort the page; they are not per-record errors', () => {
    for (const code of ['table_archived', 'schema_changed', 'not_ready']) expect(BATCH_LEVEL_CODES.has(code)).toBe(true);
  });
});

describe('[rules] inflow exceptions', () => {
  test('[rules] a landed row with a failed warn check is an exception; other issues are not, and a block check is an error instead', () => {
    expect(warnExceptions([{ kind: 'check', severity: 'warn' }, { kind: 'check', severity: 'warn' }, { kind: 'check', severity: 'block' }, { kind: 'calc' }])).toBe(2);
    expect(warnExceptions([{ kind: 'calc' }])).toBe(0);
    expect(warnExceptions(undefined)).toBe(0);
    expect(BATCH_LEVEL_CODES.has('checks_failed')).toBe(false); // a block check is a per-record error of the run, not an abort
  });
});

describe('[rules] upsertBatch exceptions', () => {
  test('[rules] upsertBatch counts a landed row with a failed warn check as an exception, and a clean row or a calc issue as none', async () => {
    const tx = new Kysely<never>({
      dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
    });
    const issues = [[{ kind: 'check', severity: 'warn' }], [{ kind: 'calc' }], []];
    let n = 0;
    const writer = { write: async () => ({ id: `r${n}`, version: 1, ruleIssues: issues[n++] }), markSeen: async () => {} };
    const up = new InflowUpserter(writer as never, { consumeRows: async () => {} } as never);
    const table = { schema: 's', physicalName: 't', columnsByKey: new Map(), table: { workspaceId: 'w' } } as unknown as TableMeta;
    const rec = (k: string) => ({ values: {}, errors: {}, skipped: false, key: k, hash: k, pending: {} });
    const counts = await up.upsertBatch(tx as never, table, { id: 's1', upsertKeyColumnId: null } as never, 'run', [rec('a'), rec('b'), rec('c')], [{}, {}, {}]);
    expect(counts).toMatchObject({ inserted: 3, failed: 0, exceptions: 1 });
  });
});

describe('[security] upsertBatch error samples', () => {
  test('[security] a failing row keeps no sample of the source record when the table has a sensitive column', async () => {
    const tx = new Kysely<never>({
      dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
    });
    const writer = { write: async () => ({ id: 'r', version: 1 }), markSeen: async () => {} };
    const up = new InflowUpserter(writer as never, { consumeRows: async () => {} } as never);
    const table = { schema: 's', physicalName: 't', columnsByKey: new Map([['uid', { type: 'sensitive' }]]), table: { workspaceId: 'w' } } as unknown as TableMeta;
    const rec = { values: {}, errors: { name: 'Required' }, skipped: false, key: 'a', hash: 'a', pending: {} };
    const counts = await up.upsertBatch(tx as never, table, { id: 's1', upsertKeyColumnId: null } as never, 'run', [rec], [{ uid: 'FICTIONAL-SOURCE-VALUE', other: 1 }]);
    expect(counts.failed).toBe(1);
    expect(JSON.stringify(counts.errors)).not.toContain('FICTIONAL-SOURCE-VALUE');
    expect(counts.errors[0]!.sample).toBeNull();
  });
});

describe('[inflow] stored physical names', () => {
  const db = new Kysely<never>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
  });
  const meta = { table: { id: '11111111-1111-1111-1111-111111111111' }, schema: 'data_x', physicalName: 'orders', schemaVersion: 3 } as unknown as TableMeta;

  test('keyLookupQuery reads the stored schema, table and column names and carries the schema_version guard', () => {
    const c = keyLookupQuery(meta, { type: 'text', physicalName: 'sku' }, ['a']).compile(db);
    expect(c.sql).toContain('"data_x"."orders"');
    expect(c.sql).toContain('"r"."sku"');
    expect(c.sql).toContain('private.assert_schema_version');
    expect(c.parameters).toEqual(expect.arrayContaining([meta.table.id, 3]));
  });
});
