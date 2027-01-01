import type { Response } from 'supertest';

/** supertest `.parse(bodyText)`: the streamed body as one UTF-8 string (CSV/JSONL downloads). */
export function bodyText(res: Response, cb: (err: Error | null, body: string) => void): void {
  let s = '';
  res.setEncoding('utf8');
  res.on('data', (c: string) => (s += c));
  res.on('end', () => cb(null, s));
}
