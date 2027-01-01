import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { exportFilename, streamCsv } from './export';

// track-b-query.md Task 11: the file name and the abort-on-failure behaviour of the streaming helper.

class FakeRes extends EventEmitter {
  headers: Record<string, string> = {};
  written: string[] = [];
  ended = false;
  destroyed = false;
  statusCode = 0;
  status(c: number) { this.statusCode = c; return this; }
  setHeader(k: string, v: string) { this.headers[k] = v; }
  write(c: string) { this.written.push(c); return true; }
  end() { this.ended = true; }
  destroy() { this.destroyed = true; this.emit('close'); }
}
const as = (r: FakeRes) => r as unknown as Response;

async function* gen(items: (string | Error)[]): AsyncGenerator<string, void, void> {
  for (const i of items) {
    if (i instanceof Error) throw i;
    yield i;
  }
}

describe('[query] export file name', () => {
  test('key and UTC date', () => expect(exportFilename('vendors', new Date('2026-09-05T23:59:59Z'))).toBe('vendors-20260905.csv'));
  test('anything outside [A-Za-z0-9_-] is replaced, never passed through', () => {
    expect(exportFilename('a"b\r\nc/d;e', new Date('2026-01-02T00:00:00Z'))).toBe('a_b__c_d_e-20260102.csv');
    expect(exportFilename('', new Date('2026-01-02T00:00:00Z'))).toBe('export-20260102.csv');
  });
});

describe('[query] export streaming', () => {
  test('sets the CSV headers and ends the response after the last chunk', async () => {
    const res = new FakeRes();
    await streamCsv(as(res), 'x-20260101.csv', gen(['a\r\n', 'b\r\n']));
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename="x-20260101.csv"');
    expect(res.written).toEqual(['a\r\n', 'b\r\n']);
    expect(res.ended).toBe(true);
    expect(res.destroyed).toBe(false);
  });
  test('a failure after the first chunk destroys the connection instead of ending the body', async () => {
    const res = new FakeRes();
    await streamCsv(as(res), 'x.csv', gen(['a\r\n', new Error('statement timeout')]));
    expect(res.written).toEqual(['a\r\n']);
    expect(res.ended).toBe(false);
    expect(res.destroyed).toBe(true);
  });
  test('a client that disconnects stops the generator', async () => {
    const res = new FakeRes();
    let pulled = 0;
    async function* endless(): AsyncGenerator<string, void, void> {
      for (;;) { pulled++; yield 'x'; }
    }
    res.write = (c: string) => { res.written.push(c); res.emit('close'); return true; };
    await streamCsv(as(res), 'x.csv', endless());
    expect(pulled).toBeLessThan(3);
    expect(res.ended).toBe(false);
  });
  test('a client already gone before streaming starts gets nothing written, and the generator is closed (finally runs)', async () => {
    const res = new FakeRes();
    res.destroyed = true;
    let cleaned = false;
    async function* g(): AsyncGenerator<string, void, void> {
      try { yield 'a'; yield 'b'; } finally { cleaned = true; }
    }
    await streamCsv(as(res), 'x.csv', g());
    expect(res.written).toEqual([]);
    expect(res.ended).toBe(false);
    expect(cleaned).toBe(true);
  });
  test('a disconnect while waiting for drain resolves the wait and closes the generator', async () => {
    const res = new FakeRes();
    let cleaned = false;
    async function* g(): AsyncGenerator<string, void, void> {
      try { for (;;) yield 'x'; } finally { cleaned = true; }
    }
    res.write = (c: string) => { res.written.push(c); setImmediate(() => res.emit('close')); return false; };
    await streamCsv(as(res), 'x.csv', g());
    expect(res.written).toEqual(['x']);
    expect(cleaned).toBe(true);
  });
});
