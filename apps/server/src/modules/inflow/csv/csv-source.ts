import { Injectable } from '@nestjs/common';
import { Readable } from 'node:stream';
import { StorageService } from '../../../common/storage/storage.service';
import { type CsvCursor, csvPinMatches } from './csv-messages';

/** The bucket the uploads land in (`0007`): private, no client policy; only the service reads it, with the secret key. */
export const IMPORT_BUCKET = 'inflow-imports' as const;

/** `missing`: the object is gone (not retryable); `transient`: Storage or the network failed (the message is retried). */
export class CsvSourceError extends Error {
  constructor(
    readonly kind: 'missing' | 'transient' | 'changed',
    message: string,
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = 'CsvSourceError';
  }
}

const SIGNED_TTL_SECONDS = 300;

/** Drops the first `n` bytes of a stream (a Storage server that ignored `Range` and sent the whole object). */
async function* skipBytes(source: AsyncIterable<Uint8Array>, n: number): AsyncGenerator<Uint8Array> {
  let left = n;
  for await (const chunk of source) {
    if (left >= chunk.length) {
      left -= chunk.length;
      continue;
    }
    yield left > 0 ? chunk.subarray(left) : chunk;
    left = 0;
  }
}

/**
 * Track E Task 12: reads a stored import server-side, in ranges. Uploads use the service-issued signed upload URL; a
 * read never touches a client path: this asks `StorageService` for a short-lived signed download URL (secret key) and
 * fetches it with `Range: bytes=<offset>-`. Note the self-hosted storage-api caps uploads at 50 MiB (`FILE_SIZE_LIMIT`),
 * below the 512 MiB bucket limit; that is a stack setting, not worked around here. The error messages carry no file
 * content and no URL (a signed URL is a credential).
 */
@Injectable()
export class InflowCsvSource {
  constructor(private readonly storage: StorageService) {}

  /**
   * (CE-M6) Refuses a replaced upload: the signed upload policy is not create-only, so the object can be overwritten while the
   * import runs. Compares the cursor's pinned generation and size with the stored object's, before each chunk's read.
   */
  async assertUnchanged(pin: Pick<CsvCursor, 'path' | 'generation' | 'size'>): Promise<void> {
    if (pin.generation === undefined && pin.size === undefined) return;
    let info: { size: number; generation: string | null } | null;
    try {
      info = await this.storage.objectInfo(IMPORT_BUCKET, pin.path);
    } catch {
      throw new CsvSourceError('transient', 'Storage could not be reached.');
    }
    if (info === null) throw new CsvSourceError('missing', 'The uploaded file no longer exists.');
    if (!csvPinMatches(pin, info)) throw new CsvSourceError('changed', 'The uploaded file was replaced after the import started.');
  }

  /**
   * The object's bytes from `offset` (to `offset + length - 1` when `length` is given), as a stream. With a pinned `generation`
   * the read itself is checked: GCS names the generation it served in `x-goog-generation`, and a different one means the file was
   * replaced between `assertUnchanged` and this GET (`changed`). A store that sends no such header (the local-disk backend is
   * create-only) is not checked here.
   */
  async open(path: string, offset: number, length?: number, signal?: AbortSignal, pin?: Pick<CsvCursor, 'generation'>): Promise<Readable> {
    let url: string;
    try {
      url = (await this.storage.signedDownloadUrl(IMPORT_BUCKET, path, SIGNED_TTL_SECONDS)).url;
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (/not found|HTTP 404/.test(msg)) throw new CsvSourceError('missing', 'The uploaded file no longer exists.');
      throw new CsvSourceError('transient', 'Storage could not sign the download.');
    }
    const range = length === undefined ? `bytes=${offset}-` : `bytes=${offset}-${offset + length - 1}`;
    let res: Response;
    try {
      res = await fetch(url, { headers: { range }, signal });
    } catch {
      throw new CsvSourceError('transient', 'Storage could not be reached.');
    }
    const served = res.headers.get('x-goog-generation');
    if (pin?.generation != null && served !== null && served !== pin.generation) {
      await res.body?.cancel().catch(() => undefined);
      throw new CsvSourceError('changed', 'The uploaded file was replaced after the import started.');
    }
    if (res.status === 416) {
      await res.body?.cancel().catch(() => undefined);
      return Readable.from([]); // an offset at or past the end: nothing left
    }
    if (res.status === 404 || res.status === 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new CsvSourceError('missing', 'The uploaded file no longer exists.');
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => undefined);
      throw new CsvSourceError('transient', `Storage answered HTTP ${res.status}.`, Number(res.headers.get('retry-after')) || null);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      throw new CsvSourceError('transient', `Storage answered HTTP ${res.status}.`);
    }
    const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>);
    if (res.status === 200 && offset > 0) return Readable.from(skipBytes(body, offset));
    return body;
  }

  /** The first line (up to 64 KiB) of the object, for delimiter detection. */
  async firstLine(path: string, signal?: AbortSignal, pin?: Pick<CsvCursor, 'generation'>): Promise<string> {
    const stream = await this.open(path, 0, 64 * 1024, signal, pin);
    const parts: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of stream) {
        const b = Buffer.from(chunk as Uint8Array);
        parts.push(b);
        size += b.length;
        if (b.includes(0x0a) || size >= 64 * 1024) break;
      }
    } finally {
      stream.destroy();
    }
    const text = Buffer.concat(parts).toString('utf8');
    const nl = text.indexOf('\n');
    return nl === -1 ? text : text.slice(0, nl);
  }
}
