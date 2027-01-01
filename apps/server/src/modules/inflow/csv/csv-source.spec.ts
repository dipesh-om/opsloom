import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { StorageService } from '../../../common/storage/storage.service';
import { InflowCsvSource } from './csv-source';

describe('[inflow] CSV source', () => {
  test('an aborted signal stops the download: the body errors instead of streaming on', async () => {
    let markClosed: () => void = () => undefined;
    const serverSawClose = new Promise<void>((r) => (markClosed = r));
    const server = createServer((req, res) => {
      res.writeHead(206, { 'content-type': 'text/csv' });
      res.write('a,b\n');
      req.on('close', markClosed);
      // the rest never comes
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/f.csv`;
    const source = new InflowCsvSource({ signedDownloadUrl: async () => ({ url }) } as unknown as StorageService);
    const ac = new AbortController();
    try {
      const stream = await source.open('p', 0, undefined, ac.signal);
      const done = new Promise<string>((resolve) => {
        stream.on('error', (e: Error) => resolve(e.name));
        stream.on('close', () => resolve('closed'));
        stream.resume();
      });
      ac.abort(); // the stream is open and the server is holding the rest back: no clock needed
      expect(['AbortError', 'closed']).toContain(await done);
      await serverSawClose; // the server's own close event, not a guess at how long it takes (the test timeout bounds a miss)
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  describe('the object generation is checked on the read itself (check-then-read race)', () => {
    /** A Storage server that answers every GET with `generation` (GCS sends it as `x-goog-generation`) and a little CSV. */
    async function withServer<T>(generation: string | null, fn: (source: InflowCsvSource) => Promise<T>): Promise<T> {
      const server = createServer((_req, res) => {
        res.writeHead(206, { 'content-type': 'text/csv', ...(generation === null ? {} : { 'x-goog-generation': generation }) });
        res.end('a,b\n1,2\n');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/f.csv`;
      try {
        return await fn(new InflowCsvSource({ signedDownloadUrl: async () => ({ url }) } as unknown as StorageService));
      } finally {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      }
    }
    const drain = async (s: NodeJS.ReadableStream): Promise<string> => {
      let out = '';
      for await (const c of s) out += String(c);
      return out;
    };

    test('a read that comes back with another generation than the pin is refused as changed, whatever assertUnchanged saw before', async () => {
      await withServer('2', async (source) => {
        await expect(source.open('p', 0, undefined, undefined, { generation: '1' })).rejects.toMatchObject({ name: 'CsvSourceError', kind: 'changed' });
        await expect(source.firstLine('p', undefined, { generation: '1' })).rejects.toMatchObject({ kind: 'changed' });
      });
    });

    test('the pinned generation reads; so does a pin with none or a store that sends no generation header', async () => {
      await withServer('1', async (source) => {
        expect(await drain(await source.open('p', 0, undefined, undefined, { generation: '1' }))).toBe('a,b\n1,2\n');
        expect(await drain(await source.open('p', 0, undefined, undefined, { generation: null }))).toBe('a,b\n1,2\n');
        expect(await drain(await source.open('p', 0))).toBe('a,b\n1,2\n');
      });
      await withServer(null, async (source) => {
        expect(await drain(await source.open('p', 0, undefined, undefined, { generation: '1' }))).toBe('a,b\n1,2\n');
      });
    });
  });
});
