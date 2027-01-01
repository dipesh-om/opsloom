import type { ColumnType, TableMeta } from '@wb/types';
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
  type Transaction,
} from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { PhysicalColumnDTO } from '../tables/table-catalog';
import { validateValues } from './row-values';

// Unit tests for the impure parts of row-values.ts (validateCell itself is fully covered in @wb/types). `member` and
// `link` need one query each (workspace_members / the target table); everything else never reaches the database, so
// a fake Kysely dialect stands in for a real connection, with its `executeQuery` answering by matching the compiled
// SQL text against a caller-supplied table.

type Handler = (compiled: CompiledQuery) => Partial<QueryResult<unknown>> | undefined;

function fakeTx(handler: Handler): Transaction<DB> {
  class FakeConnection implements DatabaseConnection {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const r = handler(compiled);
      if (!r) throw new Error(`fakeTx: no handler match for ${compiled.sql}`);
      return { rows: [], ...r } as QueryResult<R>;
    }
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('fakeTx: streamQuery unsupported');
    }
  }
  class FakeDriver implements Driver {
    async init(): Promise<void> {}
    async acquireConnection(): Promise<DatabaseConnection> {
      return new FakeConnection();
    }
    async beginTransaction(): Promise<void> {}
    async commitTransaction(): Promise<void> {}
    async rollbackTransaction(): Promise<void> {}
    async releaseConnection(): Promise<void> {}
    async destroy(): Promise<void> {}
  }
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new FakeDriver(),
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createIntrospector: (db) => new PostgresIntrospector(db),
  };
  return new Kysely<DB>({ dialect }) as unknown as Transaction<DB>;
}

const WS = '0192f000-0000-7000-8000-0000000000ee';
const TABLE_ID = '0192f000-0000-7000-8000-000000000001';
const TARGET_ID = '0192f000-0000-7000-8000-0000000000ff';
const USER_ID = '0192f000-0000-7000-8000-0000000000cc';

let seq = 0;
function col(key: string, type: ColumnType, extra: Partial<PhysicalColumnDTO> = {}): PhysicalColumnDTO {
  seq += 1;
  const id = `0192f000-0000-7000-8000-${String(seq).padStart(12, '0')}`;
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
    isSystem: false,
    linkTableId: type === 'link' ? TARGET_ID : null,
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

function metaOf(cols: PhysicalColumnDTO[]): TableMeta {
  return {
    table: {
      id: TABLE_ID,
      workspaceId: WS,
      moduleId: '0192f000-0000-7000-8000-0000000000dd',
      key: 'vendors',
      name: 'Vendors',
      singularName: 'Vendor',
      icon: null,
      color: null,
      position: 0,
      recordPrefix: 'VEN',
      titleColumnId: null,
      settings: {},
      archivedAt: null,
      ddlInProgress: false,
      columns: cols,
      workflows: [],
      checks: [],
    },
    schema: 'data_x',
    physicalName: 'vendors',
    columnsByKey: new Map(cols.map((c) => [c.key, c])),
    schemaVersion: 3,
    hasRowSubscribers: true,
    rowSequence: 'data_x.s_x',
  };
}

describe('[rows] validateValues', () => {
  const noDb = fakeTx(() => undefined); // never queried by these cases

  test('unknown key → "Unknown column"; keys are validated together, not stopped at the first error', async () => {
    const meta = metaOf([col('amount', 'number'), col('email', 'email')]);
    const r = await validateValues(noDb, meta, { amount: 'abc', email: 'x@', ghost: 1 }, { mode: 'update', origin: 'api' });
    expect(r).toEqual({ ok: false, errors: { amount: 'Expected number', email: 'Invalid email', ghost: 'Unknown column' } });
  });

  test('a deleted column key (absent from columnsByKey) is also "Unknown column"', async () => {
    const meta = metaOf([col('name', 'text')]); // 'notes' never in columnsByKey (soft-deleted or never existed)
    const r = await validateValues(noDb, meta, { notes: 'x' }, { mode: 'update', origin: 'api' });
    expect(r).toEqual({ ok: false, errors: { notes: 'Unknown column' } });
  });

  test('system column key → "Read-only column" (validateCell), not "Unknown column"', async () => {
    const meta = metaOf([col('row_no', 'auto_number', { isSystem: true, physicalName: 'row_no' })]);
    const r = await validateValues(noDb, meta, { row_no: 5 }, { mode: 'update', origin: 'api' });
    expect(r).toEqual({ ok: false, errors: { row_no: 'Read-only column' } });
  });

  test('insert mode: required column with no default and omitted from values → "Required"', async () => {
    const meta = metaOf([col('name', 'text', { required: true }), col('qty', 'number', { defaultValue: 1 })]);
    const r = await validateValues(noDb, meta, {}, { mode: 'insert', origin: 'api' });
    expect(r).toEqual({ ok: false, errors: { name: 'Required' } });
  });

  test('insert mode: defaultValue fills an omitted column; update mode never applies a default', async () => {
    const meta = metaOf([col('qty', 'number', { defaultValue: 3 })]);
    const insert = await validateValues(noDb, meta, {}, { mode: 'insert', origin: 'api' });
    expect(insert).toEqual({ ok: true, cells: { [meta.columnsByKey.get('qty')!.physicalName]: 3 } });
    const update = await validateValues(noDb, meta, {}, { mode: 'update', origin: 'api' });
    expect(update).toEqual({ ok: true, cells: {} });
  });

  test('currency at or above 1e16 → "Number is too large"; just under is fine', async () => {
    const meta = metaOf([col('amount', 'currency')]);
    const over = await validateValues(noDb, meta, { amount: 1e16 }, { mode: 'update', origin: 'api' });
    expect(over).toEqual({ ok: false, errors: { amount: 'Number is too large' } });
    const under = await validateValues(noDb, meta, { amount: 9_000_000_000_000_000 }, { mode: 'update', origin: 'api' });
    expect(under).toEqual({ ok: true, cells: { [meta.columnsByKey.get('amount')!.physicalName]: 9_000_000_000_000_000 } });
  });

  test('a plain number column is not bounded by the currency check', async () => {
    const meta = metaOf([col('big', 'number')]);
    const r = await validateValues(noDb, meta, { big: 1e16 }, { mode: 'update', origin: 'api' });
    expect(r).toEqual({ ok: true, cells: { [meta.columnsByKey.get('big')!.physicalName]: 1e16 } });
  });

  test('status column: origin ui → "Written only by the workflow"; workflow origin without runId too', async () => {
    const meta = metaOf([col('state', 'status')]);
    const asUi = await validateValues(noDb, meta, { state: 'submitted' }, { mode: 'update', origin: 'ui' });
    expect(asUi).toEqual({ ok: false, errors: { state: 'Written only by the workflow' } });
    const noRunId = await validateValues(noDb, meta, { state: 'submitted' }, { mode: 'update', origin: 'workflow' });
    expect(noRunId).toEqual({ ok: false, errors: { state: 'Written only by the workflow' } });
  });

  test('status column: workflow origin with runId accepts a trimmed string', async () => {
    const meta = metaOf([col('state', 'status')]);
    const r = await validateValues(noDb, meta, { state: '  submitted  ' }, { mode: 'update', origin: 'workflow', runId: 'run-1' });
    expect(r).toEqual({ ok: true, cells: { [meta.columnsByKey.get('state')!.physicalName]: 'submitted' } });
  });

  test('member: an active workspace member is accepted, lower-cased', async () => {
    const meta = metaOf([col('owner', 'member')]);
    const tx = fakeTx((c) => (c.sql.includes('workspace_members') ? { rows: [{ ok: true }] } : undefined));
    const r = await validateValues(tx, meta, { owner: USER_ID.toUpperCase() }, { mode: 'update', origin: 'api' });
    expect(r).toEqual({ ok: true, cells: { [meta.columnsByKey.get('owner')!.physicalName]: USER_ID.toLowerCase() } });
  });

  test('member: not an active member → "Not a member of this workspace"', async () => {
    const meta = metaOf([col('owner', 'member')]);
    const tx = fakeTx((c) => (c.sql.includes('workspace_members') ? { rows: [{ ok: false }] } : undefined));
    const r = await validateValues(tx, meta, { owner: USER_ID }, { mode: 'update', origin: 'api' });
    expect(r).toEqual({ ok: false, errors: { owner: 'Not a member of this workspace' } });
  });

  const targetCatalog = { load: async () => ({ ...metaOf([]), schema: 'data_x', physicalName: 'targets', schemaVersion: 3 }) };
  test('link: an existing target row is accepted', async () => {
    const meta = metaOf([col('vendor', 'link')]);
    const tx = fakeTx(() => ({ rows: [{ ok: true }] }));
    const r = await validateValues(tx, meta, { vendor: USER_ID }, { mode: 'update', origin: 'api', catalog: targetCatalog });
    expect(r).toEqual({ ok: true, cells: { [meta.columnsByKey.get('vendor')!.physicalName]: USER_ID.toLowerCase() } });
  });

  test('link: no such target row → "Row not found"', async () => {
    const meta = metaOf([col('vendor', 'link')]);
    const tx = fakeTx(() => ({ rows: [{ ok: false }] }));
    const r = await validateValues(tx, meta, { vendor: USER_ID }, { mode: 'update', origin: 'api', catalog: targetCatalog });
    expect(r).toEqual({ ok: false, errors: { vendor: 'Row not found' } });
  });

  test('an explicit null clears a cell (kept in `cells`, not treated as omitted)', async () => {
    const meta = metaOf([col('name', 'text')]);
    const r = await validateValues(noDb, meta, { name: null }, { mode: 'update', origin: 'api' });
    expect(r).toEqual({ ok: true, cells: { [meta.columnsByKey.get('name')!.physicalName]: null } });
  });

  const ROW_ID = '0192f000-0000-7000-8000-0000000000aa';
  const pathIn = (name: string) => `${WS}/${TABLE_ID}/${ROW_ID}/x-${name}`;
  // P Task 5 (M2): the file check takes an advisory lock and asks `row_attachments`; `attached` is that lookup's answer; a new path also needs its `row_file_uploads` ownership row (F2).
  const fileTx = (attached = false) => fakeTx((c) => (c.sql.includes('pg_advisory_xact_lock') ? { rows: [] } : c.sql.includes('row_attachments') ? { rows: attached ? [{ '?column?': 1 }] : [] } : c.sql.includes('row_file_uploads') ? { rows: [{ '?column?': 1 }] } : undefined));
  const fakeStorage = (info: { size: number; mime: string } | null) => ({ objectInfo: jest.fn().mockResolvedValue(info) });

  test('file: a new path under the row\'s own folder resolves via objectInfo; declared size/mime are replaced', async () => {
    const meta = metaOf([col('attachments', 'file')]);
    const storage = fakeStorage({ size: 5, mime: 'text/plain' });
    const path = pathIn('a.txt');
    const r = await validateValues(
      fileTx(),
      meta,
      { attachments: [{ path, name: 'a.txt', size: 999, mime: 'text/html' }] },
      { mode: 'insert', origin: 'api', file: { rowId: ROW_ID, storage } },
    );
    expect(r).toEqual({ ok: true, cells: { [meta.columnsByKey.get('attachments')!.physicalName]: [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }] } });
    expect(storage.objectInfo).toHaveBeenCalledWith('table-files', path);
  });

  test('file: a path outside the row\'s folder, or containing ".." → "File not found" (no storage lookup)', async () => {
    const meta = metaOf([col('attachments', 'file')]);
    const storage = fakeStorage({ size: 5, mime: 'text/plain' });
    for (const bad of [`elsewhere/x`, `${WS}/${TABLE_ID}/other-row/x`, pathIn('../etc/passwd')]) {
      const r = await validateValues(
        fileTx(),
        meta,
        { attachments: [{ path: bad, name: 'x', size: 1, mime: 'text/plain' }] },
        { mode: 'insert', origin: 'api', file: { rowId: ROW_ID, storage } },
      );
      expect(r).toEqual({ ok: false, errors: { attachments: 'File not found' } });
    }
    expect(storage.objectInfo).not.toHaveBeenCalled();
  });

  test('file: a well-formed path that was never uploaded (objectInfo → null) → "File not found"', async () => {
    const meta = metaOf([col('attachments', 'file')]);
    const storage = fakeStorage(null);
    const r = await validateValues(
      fileTx(),
      meta,
      { attachments: [{ path: pathIn('a.txt'), name: 'a.txt', size: 1, mime: 'text/plain' }] },
      { mode: 'insert', origin: 'api', file: { rowId: ROW_ID, storage } },
    );
    expect(r).toEqual({ ok: false, errors: { attachments: 'File not found' } });
  });

  test('file: a path already in the cell\'s current value is trusted as-is, without a storage lookup', async () => {
    const meta = metaOf([col('attachments', 'file')]);
    const physical = meta.columnsByKey.get('attachments')!.physicalName;
    const storage = fakeStorage({ size: 999, mime: 'text/html' }); // would be wrong if this were ever called
    const path = pathIn('a.txt');
    const currentRef = { path, name: 'a.txt', size: 5, mime: 'text/plain' };
    const r = await validateValues(
      fileTx(),
      meta,
      { attachments: [{ path, name: 'renamed.txt', size: 12345, mime: 'application/octet-stream' }] },
      { mode: 'update', origin: 'api', file: { rowId: ROW_ID, storage, currentRec: { [physical]: [currentRef] } } },
    );
    expect(r).toEqual({ ok: true, cells: { [physical]: [currentRef] } });
    expect(storage.objectInfo).not.toHaveBeenCalled();
  });

  test('file: a path that is a row attachment (live or soft-deleted) → "File not found", no storage lookup (P Task 5, M2)', async () => {
    const meta = metaOf([col('attachments', 'file')]);
    const storage = fakeStorage({ size: 5, mime: 'text/plain' });
    const r = await validateValues(
      fileTx(true),
      meta,
      { attachments: [{ path: pathIn('a.txt'), name: 'a.txt', size: 1, mime: 'text/plain' }] },
      { mode: 'insert', origin: 'api', file: { rowId: ROW_ID, storage } },
    );
    expect(r).toEqual({ ok: false, errors: { attachments: 'File not found' } });
    expect(storage.objectInfo).not.toHaveBeenCalled();
  });

  test('file: an empty array clears the cell to null without any file checks', async () => {
    const meta = metaOf([col('attachments', 'file')]);
    const storage = fakeStorage(null);
    const r = await validateValues(noDb, meta, { attachments: [] }, { mode: 'update', origin: 'api', file: { rowId: ROW_ID, storage } });
    expect(r).toEqual({ ok: true, cells: { [meta.columnsByKey.get('attachments')!.physicalName]: null } });
    expect(storage.objectInfo).not.toHaveBeenCalled();
  });
});
