// A multipart/form-data body built from in-memory parts, for guarded outbound calls that send file bytes (never a URL).
// The boundary is random per body and is checked not to occur in any part; names and filenames cannot break out of
// their header (quotes, backslashes and control characters are refused, not escaped).
import { randomBytes } from 'node:crypto';

export interface MultipartFile {
  field: string;
  filename: string;
  mime: string;
  bytes: Uint8Array;
}

const TOKEN = /^[A-Za-z0-9._-]{1,64}$/;
const FILENAME = /^[A-Za-z0-9._ -]{1,200}$/;
const MIME = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;

/** The checks that need no bytes (field names, filenames), so a caller can refuse a bad request before reading any file. */
export function assertMultipartNames(fields: Record<string, string>, files: { field: string; filename: string }[]): void {
  for (const k of Object.keys(fields)) if (!TOKEN.test(k)) throw new Error('multipart: invalid field name');
  for (const f of files) {
    if (!TOKEN.test(f.field)) throw new Error('multipart: invalid field name');
    if (!FILENAME.test(f.filename)) throw new Error('multipart: invalid filename');
  }
}

/** A Buffer over the same memory (no copy); the one copy left is the final concat. */
const view = (b: Uint8Array): Buffer => Buffer.from(b.buffer, b.byteOffset, b.byteLength);

export function buildMultipart(fields: Record<string, string>, files: MultipartFile[]): { body: Buffer; contentType: string } {
  assertMultipartNames(fields, files);
  for (const f of files) if (!MIME.test(f.mime)) throw new Error('multipart: invalid content type');
  let boundary = '';
  const clashes = (b: string): boolean => Object.values(fields).some((v) => v.includes(b)) || files.some((f) => view(f.bytes).includes(b));
  do boundary = `----wb${randomBytes(16).toString('hex')}`;
  while (clashes(boundary));
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  for (const f of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\nContent-Type: ${f.mime}\r\n\r\n`, 'utf8'), view(f.bytes), Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}
