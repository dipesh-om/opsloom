import type { BulkRow, BulkRunItem, Target } from './target.ts';
import type { Row, Source } from './sources/source.ts';

// Test support for the runner and the CLI: an in-memory source and a target that records what it was sent. All data is fictional.

export function fakeSource(rows: Row[]): Source & { rows: Row[] } {
  return {
    rows,
    batches(q) {
      const todo = [...rows].sort((a, b) => Number(a[q.id]) - Number(b[q.id]));
      return (async function* () {
        for (let i = 0; i < todo.length; i += 3) yield todo.slice(i, i + 3).map((r) => ({ ...r }));
      })();
    },
    watermark: (q, row) => ({ id: row[q.id] as number, updatedAt: row[q.updatedAt!] as string }),
    async close() {},
  };
}

export interface Fake extends Target {
  calls: string[];
  rowsSent: BulkRow[][];
  runsSent: BulkRunItem[][];
  refuseRow: (r: BulkRow) => string | undefined;
  refuseRun: (r: BulkRunItem) => string | undefined;
  runStatus: (r: BulkRunItem) => 'adopted' | 'moved' | 'unchanged';
  policies: (string | undefined)[];
  fail: Error | undefined;
}
export function fakeTarget(): Fake {
  let n = 0;
  const f: Fake = {
    calls: [],
    rowsSent: [],
    runsSent: [],
    refuseRow: () => undefined,
    refuseRun: () => undefined,
    runStatus: () => 'adopted',
    policies: [],
    fail: undefined,
    async openWindow() {
      throw new Error('never');
    },
    async openBatch(kind, tableId, source, key) {
      f.calls.push(`openBatch ${kind}`);
      return { id: `batch-${++n}`, key, kind, tableId, source };
    },
    async closeBatch(id) {
      f.calls.push(`closeBatch ${id}`);
      return { id };
    },
    async bulkRows(_b, rows) {
      f.calls.push('bulkRows');
      if (f.fail) throw f.fail;
      f.rowsSent.push(rows);
      const results = rows.map((r) => {
        const why = f.refuseRow(r);
        return why ? { id: r.id, status: 'refused' as const, reason: why } : { id: r.id, status: 'inserted' as const };
      });
      const refused = results.filter((r) => r.status === 'refused').length;
      return { results, inserted: results.length - refused, updated: 0, unchanged: 0, refused };
    },
    async bulkRuns(_b, items, o) {
      f.calls.push('bulkRuns');
      f.policies.push(o?.timerPolicy);
      f.runsSent.push(items);
      const results = items.map((i) => {
        const why = f.refuseRun(i);
        return why ? { rowId: i.rowId, status: 'refused' as const, reason: why } : { rowId: i.rowId, status: f.runStatus(i) };
      });
      const c = (s: string): number => results.filter((r) => r.status === s).length;
      return { results, adopted: c('adopted'), moved: c('moved'), unchanged: c('unchanged'), refused: c('refused') };
    },
    async history() {
      throw new Error('never');
    },
    async ledger() {
      throw new Error('never');
    },
  };
  return f;
}
