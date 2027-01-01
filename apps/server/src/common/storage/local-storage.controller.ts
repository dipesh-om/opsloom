import { createReadStream, type WriteStream } from 'node:fs';
import { type FileHandle, open, unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { Controller, Get, HttpCode, Post, Query, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { Contract } from '../contract';
import { Public } from '../decorators';
import { PlatformError } from '../errors';
import { InsufficientSpaceError, LOCAL_MAX_UPLOAD_BYTES, LocalDiskStorage, ObjectExistsError, TokenUsedError } from './local-disk-storage';
import type { UploadClaims } from './local-token';
import { contentDisposition, normalizeMime } from './storage-common';
import { StorageService } from './storage.service';

// Routes of the local-disk backend. Public (no JWT) and authorized solely by the HMAC token, which carries bucket and
// path: no key ever comes from the client. CORS is the app-wide policy (`setup.ts`: builder + ops origins; a multipart
// POST is a simple request, so no preflight; `content-disposition` is an exposed header).

/** The backend the multer engine (built before DI exists) streams into; set by the controller constructor. */
const current: { backend: LocalDiskStorage | null } = { backend: null };

/** Cap on uploads streaming at once (per process); beyond it the route answers 503. */
export const LOCAL_MAX_INFLIGHT_UPLOADS = 16;
let inflight = 0;
/** Test hooks: read / force the in-flight count. */
export const inflightUploads = (): number => inflight;
export const setInflightUploadsForTest = (n: number): void => {
  inflight = n;
};

interface WbFile {
  path: string;
  size: number;
  wbClaims?: UploadClaims;
}

/**
 * multer storage engine: validates the token (the `token` field must precede the file part), checks the part's
 * Content-Type against the token, then streams to a temp file under `<root>/.tmp`, aborting as soon as the token's
 * `maxBytes` is exceeded. Everything it writes is deleted again on any failure.
 */
const engine = {
  _handleFile(
    req: Request,
    file: { stream: NodeJS.ReadableStream & { destroy(e?: Error): void; unpipe(): void; resume(): void }; mimetype: string },
    cb: (err: unknown, info?: Partial<WbFile>) => void,
  ): void {
    const backend = current.backend;
    const token = (req.body as Record<string, unknown> | undefined)?.token;
    const claims = backend?.verifyUpload(token);
    const drain = (err: PlatformError): void => {
      file.stream.resume();
      cb(err);
    };
    if (!backend) return drain(new PlatformError('not_found', 'Not found'));
    if (!claims) return drain(new PlatformError('forbidden', 'Upload not authorized'));
    if (normalizeMime(file.mimetype ?? '') !== claims.mime) return drain(new PlatformError('mime_not_allowed', 'File type not allowed'));
    if (inflight >= LOCAL_MAX_INFLIGHT_UPLOADS) return drain(new PlatformError('queue_backpressure', 'Too many uploads in progress'));
    inflight++;
    let size = 0;
    let failed: PlatformError | Error | null = null;
    let finished = false;
    let claimed = false;
    let tmp: string | null = null;
    let out: WriteStream | null = null;
    let handle: FileHandle | null = null;
    // every listener is attached before the first await, so no event (error, 'limit', data) can be missed
    const counter = new Transform({
      transform(chunk: Buffer, _enc, next): void {
        size += chunk.length;
        if (size > claims.maxBytes) return next(new PlatformError('file_too_large', 'File too large'));
        next(null, chunk);
      },
    });
    const cleanup = (): void => {
      if (claimed) void backend.releaseToken(claims.jti);
      const file = tmp;
      if (out && !out.closed) out.once('close', () => void unlink(file as string).catch(() => undefined));
      else if (file) void unlink(file).catch(() => undefined);
      if (out) out.destroy();
      else if (handle) void handle.close().catch(() => undefined);
    };
    const fail = (e: unknown): void => {
      if (failed || finished) return;
      failed = e instanceof Error ? e : new Error('Upload failed');
      inflight--;
      file.stream.unpipe();
      file.stream.resume();
      counter.destroy();
      cleanup();
      cb(failed instanceof PlatformError ? failed : new PlatformError('internal', 'Upload failed'));
    };
    file.stream.on('error', fail);
    (file.stream as unknown as { on(ev: 'limit', f: () => void): void }).on('limit', () => fail(new PlatformError('file_too_large', 'File too large')));
    counter.on('error', fail);
    (file.stream as unknown as { pipe(d: unknown): void }).pipe(counter);
    void (async () => {
      try {
        await backend.assertUploadable(claims.bucket, claims.path, claims.maxBytes);
        if (failed) return;
        await backend.claimToken(claims.jti);
        claimed = true;
        if (failed) return cleanup();
        tmp = await backend.newTempPath();
        if (failed) return cleanup();
        handle = await open(tmp, 'wx', 0o600);
      } catch (e) {
        if (e instanceof ObjectExistsError || e instanceof TokenUsedError) return fail(new PlatformError('conflict', 'Already uploaded'));
        if (e instanceof InsufficientSpaceError) return fail(new PlatformError('queue_backpressure', 'Storage is full'));
        return fail(e);
      }
      if (failed) {
        // failed while the file was being created: nothing is streaming into it, so remove it here
        cleanup();
        return;
      }
      const stream = handle.createWriteStream({ autoClose: true });
      out = stream;
      stream.on('error', fail);
      stream.on('finish', () => {
        if (failed) return;
        finished = true;
        inflight--;
        cb(null, { path: tmp as string, size, wbClaims: claims });
      });
      counter.pipe(stream);
    })().catch(fail);
  },
  _removeFile(_req: Request, file: Partial<WbFile>, cb: (err: Error | null) => void): void {
    if (!file.path) return cb(null);
    unlink(file.path).then(() => cb(null), () => cb(null));
  },
};

/** `bytes=a-b` / `bytes=a-` / `bytes=-n` for a file of `size`; `null` = no or unusable header (serve it whole), `'bad'` = 416. */
function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'bad' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return 'bad';
  return { start, end };
}

@Controller('v1/storage/local')
export class LocalStorageController {
  constructor(private readonly storage: StorageService) {
    current.backend = storage.local();
  }

  private backend(): LocalDiskStorage {
    const b = this.storage.local();
    if (!b) throw new PlatformError('not_found', 'Not found');
    current.backend = b;
    return b;
  }

  /** `POST /v1/storage/local/upload`: multipart `token` (first) + `file`. 204 on success; create-only (409 if the object exists). */
  @Post('upload')
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @Public()
  @UseInterceptors(FileInterceptor('file', { storage: engine, limits: { fileSize: LOCAL_MAX_UPLOAD_BYTES, files: 1, fields: 4, parts: 6 } }))
  async upload(@UploadedFile() file: WbFile | undefined): Promise<void> {
    // 404 under the GCS backend: reached only when the engine let the request through, which needs a local backend
    const backend = this.backend();
    const claims = file?.wbClaims;
    if (!file || !claims) throw new PlatformError('bad_request', 'A file is required');
    try {
      await backend.publish(claims.bucket, claims.path, file.path, claims.mime);
    } catch (e) {
      if (e instanceof ObjectExistsError) throw new PlatformError('conflict', 'Already uploaded');
      await backend.releaseToken(claims.jti); // nothing was published: the token may be retried
      throw new PlatformError('internal', 'Upload failed');
    } finally {
      await unlink(file.path).catch(() => undefined);
    }
  }

  /** `GET /v1/storage/local/download?t=<token>`: streams the object (single `Range` supported). */
  @Get('download')
  @Contract({ response: null })
  @Public()
  async download(@Query('t') t: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    const backend = this.backend();
    const claims = backend.verifyDownload(t);
    if (!claims) throw new PlatformError('forbidden', 'Download not authorized');
    const found = await backend.openRead(claims.bucket, claims.path).catch(() => null);
    if (!found) throw new PlatformError('not_found', 'Not found');
    const { info, file } = found;
    res.setHeader('Content-Type', info.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Accept-Ranges', 'bytes');
    if (claims.name !== undefined) res.setHeader('Content-Disposition', contentDisposition(claims.name));
    const range = parseRange(req.headers.range, info.size);
    if (range === 'bad') {
      res.status(416).setHeader('Content-Range', `bytes */${info.size}`);
      res.end();
      return;
    }
    if (range) {
      res.status(206);
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${info.size}`);
      res.setHeader('Content-Length', String(range.end - range.start + 1));
    } else {
      res.setHeader('Content-Length', String(info.size));
    }
    if (info.size === 0) {
      res.end();
      return;
    }
    const stream = createReadStream(file, range ? { start: range.start, end: range.end } : {});
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }
}
