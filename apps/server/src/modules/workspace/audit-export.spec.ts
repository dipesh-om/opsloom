import { type AuditExportColumn, AUDIT_EXPORT_BATCH, auditChunk, auditExportChunks, auditFilename, primed } from './audit-export';

type Row = { id: string; note: string | null };
const COLS: AuditExportColumn<Row>[] = [
  { header: 'id', cell: (r) => r.id },
  { header: 'note', cell: (r) => r.note },
];

describe('[tenancy] export text', () => {
  test('csv: header once, RFC 4180 quoting, formula guard, null as empty', () => {
    const rows: Row[] = [
      { id: '1', note: 'a,"b"' },
      { id: '2', note: '=HYPERLINK("http://x")' },
      { id: '3', note: null },
    ];
    expect(auditChunk(rows, 'csv', COLS, true)).toBe('id,note\r\n1,"a,""b"""\r\n2,"\'=HYPERLINK(""http://x"")"\r\n3,\r\n');
    expect(auditChunk(rows.slice(2), 'csv', COLS, false)).toBe('3,\r\n');
  });

  test('jsonl: one object per line, the row as it is, no header', () => {
    expect(auditChunk([{ id: '1', note: null }], 'jsonl', COLS, true)).toBe('{"id":"1","note":null}\n');
    expect(auditChunk([], 'jsonl', COLS, true)).toBe('');
  });

  test('the file name carries the two dates and nothing from the request text', () => {
    expect(auditFilename('workspace', '2026-10-01T00:00:00Z', '2026-10-13T23:59:59.999Z', 'csv')).toBe('workspace-audit-20261001-20261013.csv');
    expect(auditFilename('platform', '2026-10-01T05:00:00+05:30', '2026-10-02T00:00:00Z', 'jsonl')).toBe('platform-audit-20260930-20261002.jsonl');
  });
});

describe('[tenancy] export stream', () => {
  const pages = (n: number): ((after: string | null) => Promise<{ rows: Row[]; next: string | null }>) => async (after) => {
    const i = after === null ? 0 : Number(after);
    return { rows: [{ id: String(i), note: null }], next: i + 1 < n ? String(i + 1) : null };
  };
  const run = async (gen: AsyncGenerator<string>) => {
    let out = '';
    for await (const c of gen) out += c;
    return out;
  };

  test('pages are chained, the entry is written once at the end with the row count', async () => {
    const audit = jest.fn(async () => undefined);
    const out = await run(auditExportChunks({ format: 'csv', columns: COLS, page: pages(3), audit, maxRows: 10 }));
    expect(out).toBe('id,note\r\n0,\r\n1,\r\n2,\r\n');
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(3, true);
  });

  test('a consumer that stops early still leaves an incomplete entry with the rows it was handed', async () => {
    const audit = jest.fn(async () => undefined);
    const gen = auditExportChunks({ format: 'jsonl', columns: COLS, page: pages(5), audit, maxRows: 10 });
    await gen.next();
    await gen.next();
    await gen.return();
    expect(audit).toHaveBeenCalledWith(2, false);
  });

  test('a failing entry write fails the transfer: no export without a trail', async () => {
    const audit = jest.fn(async () => {
      throw new Error('audit down');
    });
    await expect(run(auditExportChunks({ format: 'csv', columns: COLS, page: pages(1), audit, maxRows: 10 }))).rejects.toThrow('audit down');
  });

  test('more rows than the cap stop the export and are recorded as incomplete', async () => {
    const audit = jest.fn(async () => undefined);
    await expect(run(auditExportChunks({ format: 'jsonl', columns: COLS, page: pages(5), audit, maxRows: 2 }))).rejects.toThrow(/over 2 rows/);
    expect(audit).toHaveBeenCalledWith(2, false);
  });

  test('primed surfaces a failing first batch before anything is written, and replays the first chunk', async () => {
    const failing = auditExportChunks<Row>({ format: 'csv', columns: COLS, page: async () => Promise.reject(new Error('boom')), audit: async () => undefined, maxRows: 5 });
    await expect(primed(failing)).rejects.toThrow('boom');
    expect(await run(await primed(auditExportChunks({ format: 'csv', columns: COLS, page: pages(2), audit: async () => undefined, maxRows: 5 })))).toBe('id,note\r\n0,\r\n1,\r\n');
  });

  test('the batch is the same 500 the table export uses', () => expect(AUDIT_EXPORT_BATCH).toBe(500));
});
