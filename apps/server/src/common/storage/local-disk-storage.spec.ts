import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uuidv7 } from '@wb/types';
import { DEV_STORAGE_TOKEN_SECRET, type Env } from '../../config/env';
import { InsufficientSpaceError, LocalDiskStorage, ObjectExistsError, TokenUsedError } from './local-disk-storage';
import { signLocalToken, verifyLocalToken } from './local-token';
import { importFilePath, ObjectTooLargeError, tableFilePath } from './storage-common';

const SECRET = 'unit-test-secret-unit-test-secret-0123';
let root: string;

function env(over: Partial<Env> = {}): Env {
  return { NODE_ENV: 'test', STORAGE_LOCAL_DIR: root, STORAGE_TOKEN_SECRET: SECRET, STORAGE_PUBLIC_URL: 'http://127.0.0.1:3003', PLATFORM_PUBLIC_URL: 'http://127.0.0.1:3003', ...over } as Env;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wb-local-storage-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const WS = uuidv7();
const T = uuidv7();
const R = uuidv7();

/** Puts a temp file through `publish`, like the upload route does. */
async function put(s: LocalDiskStorage, bucket: 'table-files' | 'inflow-imports', path: string, content: string, mime = 'text/plain'): Promise<void> {
  const tmp = await s.newTempPath();
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    await s.publish(bucket, path, tmp, mime);
  } finally {
    rmSync(tmp, { force: true });
  }
}

describe('[security] LocalDiskStorage construction', () => {
  test('production needs an absolute directory and refuses the dev secret', () => {
    expect(() => new LocalDiskStorage(env({ NODE_ENV: 'production', STORAGE_LOCAL_DIR: 'rel/dir' }))).toThrow(/absolute/);
    expect(() => new LocalDiskStorage(env({ NODE_ENV: 'production', STORAGE_LOCAL_DIR: undefined }))).toThrow(/STORAGE_LOCAL_DIR/);
    expect(() => new LocalDiskStorage(env({ NODE_ENV: 'production', STORAGE_TOKEN_SECRET: DEV_STORAGE_TOKEN_SECRET }))).toThrow(/development/);
    expect(() => new LocalDiskStorage(env({ NODE_ENV: 'development', STORAGE_TOKEN_SECRET: DEV_STORAGE_TOKEN_SECRET }))).toThrow(/development/);
    expect(() => new LocalDiskStorage(env({ STORAGE_TOKEN_SECRET: 'short' }))).toThrow(/32/);
    expect(() => new LocalDiskStorage(env({ NODE_ENV: 'production' }))).not.toThrow();
  });
});

describe('[security] local storage tokens', () => {
  // Flips one bit in the middle of the decoded bytes. The old tamper replaced the last two base64url characters with 'AA', which changes nothing
  // when the MAC already ends that way (the last character holds only 4 data bits: about 1 token in 1000), so the check passed by luck.
  const flipMiddleBit = (b64: string): string => {
    const bytes = Buffer.from(b64, 'base64url');
    bytes[bytes.length >> 1] ^= 0x01;
    return bytes.toString('base64url');
  };
  const claims = { v: 1 as const, kind: 'up' as const, bucket: 'table-files' as const, path: 'a/b', maxBytes: 5, mime: 'text/plain', jti: 'jti-jti-jti-jti-0123', exp: Date.now() + 60_000 };
  test('a token without a safe jti is refused', () => {
    for (const jti of [undefined, '', 'short', '../../etc/passwd-passwd', 'a/b/c/d/e/f/g/h/i/j']) {
      const { jti: _j, ...rest } = claims;
      expect(verifyLocalToken(SECRET, signLocalToken(SECRET, (jti === undefined ? rest : { ...rest, jti }) as never), 'up')).toBeNull();
    }
  });
  test('round trip', () => expect(verifyLocalToken(SECRET, signLocalToken(SECRET, claims), 'up')).toEqual(claims));
  test('tampered payload, tampered MAC, wrong secret, garbage', () => {
    const t = signLocalToken(SECRET, claims);
    const [v, p, m] = t.split('.') as [string, string, string];
    const forged = Buffer.from(JSON.stringify({ ...claims, path: 'x/y' })).toString('base64url');
    expect(verifyLocalToken(SECRET, `${v}.${forged}.${m}`, 'up')).toBeNull();
    expect(forged).not.toBe(p); // the forgery really is another payload
    const badMac = flipMiddleBit(m);
    expect(badMac).not.toBe(m); // a tamper that left the MAC as it was would prove nothing
    expect(verifyLocalToken(SECRET, `${v}.${p}.${badMac}`, 'up')).toBeNull();
    expect(verifyLocalToken(SECRET, `${v}.${p}.${m.slice(0, -4)}`, 'up')).toBeNull(); // a truncated MAC
    expect(verifyLocalToken('another-secret-another-secret-0123456', t, 'up')).toBeNull();
    for (const g of ['', 'abc', 'v1..', 'v2.a.b', null, 5, `${t}.x`]) expect(verifyLocalToken(SECRET, g, 'up')).toBeNull();
  });
  test('a MAC that already ends in "AA" is still tampered: the old last-two-characters edit was a no-op on about 1 token in 1000', () => {
    let t = '';
    for (let exp = 1_000_000; !/\.[A-Za-z0-9_-]*A[ABCD]$/.test(t); exp++) t = signLocalToken(SECRET, { ...claims, exp });
    const [v, p, m] = t.split('.') as [string, string, string];
    const old = `${m.slice(0, -2)}AA`;
    expect(Buffer.from(old, 'base64url').equals(Buffer.from(m, 'base64url'))).toBe(true); // the old edit left the decoded MAC unchanged: this token was accepted
    expect(verifyLocalToken(SECRET, `${v}.${p}.${old}`, 'up', 0)).not.toBeNull();
    expect(verifyLocalToken(SECRET, `${v}.${p}.${flipMiddleBit(m)}`, 'up', 0)).toBeNull();
  });
  test('purpose: an upload token is not a download token, and the reverse', () => {
    const up = signLocalToken(SECRET, claims);
    expect(verifyLocalToken(SECRET, up, 'down')).toBeNull();
    const down = signLocalToken(SECRET, { v: 1, kind: 'down', bucket: 'table-files', path: 'a/b', exp: Date.now() + 60_000 });
    expect(verifyLocalToken(SECRET, down, 'up')).toBeNull();
    expect(verifyLocalToken(SECRET, down, 'down')).not.toBeNull();
    // a payload relabelled to the other kind with a MAC made for the first is refused too
    const [v, , m] = up.split('.') as [string, string, string];
    const relabel = Buffer.from(JSON.stringify({ ...claims, kind: 'down' })).toString('base64url');
    expect(verifyLocalToken(SECRET, `${v}.${relabel}.${m}`, 'down')).toBeNull();
  });
  test('expired', () => {
    const t = signLocalToken(SECRET, { ...claims, exp: Date.now() - 1 });
    expect(verifyLocalToken(SECRET, t, 'up')).toBeNull();
    expect(verifyLocalToken(SECRET, signLocalToken(SECRET, claims), 'up', Date.now() + 61_000)).toBeNull();
  });
  test('unknown bucket in a (correctly signed) token is refused', () => {
    expect(verifyLocalToken(SECRET, signLocalToken(SECRET, { ...claims, bucket: 'nope' as never }), 'up')).toBeNull();
  });
});

describe('[rows] LocalDiskStorage signing', () => {
  test('signedUploadUrl: absolute url, token field, 15 min, claims carry bucket/path/limits', async () => {
    const s = new LocalDiskStorage(env());
    const path = tableFilePath(WS, T, R, 'a.txt');
    const before = Date.now();
    const dto = await s.signedUploadUrl('table-files', path, { maxBytes: 10, mime: 'Text/Plain; charset=utf-8' });
    expect(dto).toMatchObject({ path, url: 'http://127.0.0.1:3003/v1/storage/local/upload', method: 'POST' });
    expect(Object.keys(dto.fields)).toEqual(['token']);
    expect(s.verifyUpload(dto.fields.token)).toMatchObject({ bucket: 'table-files', path, maxBytes: 10, mime: 'text/plain' });
    expect(Date.parse(dto.expiresAt)).toBeGreaterThanOrEqual(before + 15 * 60_000 - 1000);
    expect(Date.parse(dto.expiresAt)).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 1000);
  });
  test.each([[-1], [1.5], [Number.NaN]])('refuses maxBytes %p', async (maxBytes) => {
    await expect(new LocalDiskStorage(env()).signedUploadUrl('table-files', `${WS}/x`, { maxBytes, mime: 'text/plain' })).rejects.toThrow(/maxBytes/);
  });
  test('refuses an empty mime, a bad path and a foreign bucket', async () => {
    const s = new LocalDiskStorage(env());
    await expect(s.signedUploadUrl('table-files', `${WS}/x`, { maxBytes: 1, mime: '' })).rejects.toThrow(/mime/);
    await expect(s.signedUploadUrl('table-files', '../x', { maxBytes: 1, mime: 'a/b' })).rejects.toThrow(/path/);
    await expect(s.signedUploadUrl('other' as never, 'x', { maxBytes: 1, mime: 'a/b' })).rejects.toThrow(/bucket/);
  });
  test('signedDownloadUrl: absolute url with a download token carrying the name', async () => {
    const s = new LocalDiskStorage(env({ STORAGE_PUBLIC_URL: 'https://api.example.com/' }));
    const { url, expiresAt } = await s.signedDownloadUrl('inflow-imports', `${WS}/f`, 60, { downloadName: 'my file.csv' });
    expect(url.startsWith('https://api.example.com/v1/storage/local/download?t=')).toBe(true);
    expect(s.verifyDownload(new URL(url).searchParams.get('t'))).toMatchObject({ bucket: 'inflow-imports', path: `${WS}/f`, name: 'my file.csv' });
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    await expect(s.signedDownloadUrl('inflow-imports', `${WS}/f`, 0)).rejects.toThrow(/ttlSeconds/);
  });
});

describe('[security] LocalDiskStorage paths', () => {
  test.each(['../etc/passwd', '/abs', 'a/../b', 'a//b', 'a\\b', '', 'a/./b'])('refuses path %j', async (p) => {
    const s = new LocalDiskStorage(env());
    await expect(s.objectInfo('table-files', p)).rejects.toThrow(/path/);
    await expect(s.remove('table-files', [p])).rejects.toThrow(/path/);
  });
  test('refuses a foreign bucket and a bad prefix', async () => {
    const s = new LocalDiskStorage(env());
    await expect(s.objectInfo('x' as never, 'a')).rejects.toThrow(/bucket/);
    await expect(s.removePrefix('table-files', 'no-slash')).rejects.toThrow(/prefix/);
    await expect(s.removePrefix('table-files', '../')).rejects.toThrow(/prefix/);
  });
  test('a symlinked object, or a symlinked folder, is refused', async () => {
    const s = new LocalDiskStorage(env());
    const outside = mkdtempSync(join(tmpdir(), 'wb-outside-'));
    try {
      writeFileSync(join(outside, 'secret'), 'top secret');
      mkdirSync(join(root, 'table-files', WS), { recursive: true });
      symlinkSync(join(outside, 'secret'), join(root, 'table-files', WS, 'link'));
      await expect(s.objectInfo('table-files', `${WS}/link`)).rejects.toThrow(/symbolic/);
      symlinkSync(outside, join(root, 'table-files', 'dirlink'));
      await expect(s.objectInfo('table-files', 'dirlink/secret')).rejects.toThrow(/symbolic/);
      const tmp = await s.newTempPath();
      writeFileSync(tmp, 'x');
      await expect(s.publish('table-files', 'dirlink/new', tmp, 'text/plain')).rejects.toThrow(/symbolic/);
      expect(existsSync(join(outside, 'new'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('[rows] LocalDiskStorage objects', () => {
  const path = tableFilePath(WS, T, R, 'a.txt');
  test('publish then objectInfo: size, mime, generation; modes 0600/0700', async () => {
    const s = new LocalDiskStorage(env());
    expect(await s.objectInfo('table-files', path)).toBeNull();
    await put(s, 'table-files', path, 'hello', 'text/plain');
    await expect(s.objectInfo('table-files', path)).resolves.toEqual({ size: 5, mime: 'text/plain', generation: expect.any(String) });
    expect(statSync(join(root, 'table-files', path)).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, 'table-files', WS)).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, '.meta', 'table-files', `${path}.json`)).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(root, '.tmp'))).toEqual([]);
  });
  test('create-only: a second publish to the same key fails and leaves the first intact', async () => {
    const s = new LocalDiskStorage(env());
    await put(s, 'table-files', path, 'first', 'text/plain');
    await expect(put(s, 'table-files', path, 'second!', 'text/csv')).rejects.toBeInstanceOf(ObjectExistsError);
    await expect(s.objectInfo('table-files', path)).resolves.toMatchObject({ size: 5, mime: 'text/plain' });
    expect(readdirSync(join(root, '.tmp'))).toEqual([]);
  });
  test('racing publishes: exactly one wins', async () => {
    const s = new LocalDiskStorage(env());
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => put(s, 'table-files', path, `v${i}`)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
  test('an object without a sidecar reads as missing; buckets are separate', async () => {
    const s = new LocalDiskStorage(env());
    mkdirSync(join(root, 'table-files', WS), { recursive: true });
    writeFileSync(join(root, 'table-files', path.split('/').slice(0, 1).join('/'), 'bare'), 'x');
    expect(await s.objectInfo('table-files', `${WS}/bare`)).toBeNull();
    const imp = importFilePath(WS, uuidv7(), 'rows.csv');
    await put(s, 'inflow-imports', imp, 'a,b\n', 'text/csv');
    expect(await s.objectInfo('inflow-imports', imp)).toMatchObject({ size: 4 });
    expect(await s.objectInfo('table-files', imp)).toBeNull();
  });
  test('remove ignores missing, deletes object and sidecar, prunes empty dirs', async () => {
    const s = new LocalDiskStorage(env());
    await put(s, 'table-files', path, 'x');
    await s.remove('table-files', [path, tableFilePath(WS, T, R, 'never.txt')]);
    expect(await s.objectInfo('table-files', path)).toBeNull();
    expect(existsSync(join(root, '.meta', 'table-files', `${path}.json`))).toBe(false);
    expect(existsSync(join(root, 'table-files', WS))).toBe(false);
    await put(s, 'table-files', path, 'y'); // key reusable after remove
  });
  test('removePrefix removes the folder and nothing outside it', async () => {
    const s = new LocalDiskStorage(env());
    const keep = tableFilePath(WS, uuidv7(), R, 'keep.txt');
    const gone = [tableFilePath(WS, T, R, 'c.txt'), tableFilePath(WS, T, uuidv7(), 'd.txt')];
    for (const p of [keep, ...gone]) await put(s, 'table-files', p, 'x');
    await s.removePrefix('table-files', `${WS}/${T}/`);
    for (const p of gone) expect(await s.objectInfo('table-files', p)).toBeNull();
    expect(await s.objectInfo('table-files', keep)).not.toBeNull();
    await s.removePrefix('table-files', `${WS}/${T}/`); // missing: fine
  });
});

describe('[rows] LocalDiskStorage.copy (CE-M5b)', () => {
  const src = tableFilePath(WS, T, R, 'a.txt');
  const dst = tableFilePath(WS, T, uuidv7(), 'a.txt');
  test('copies the bytes and mime to a new key and leaves the source', async () => {
    const s = new LocalDiskStorage(env());
    await put(s, 'table-files', src, 'hello', 'text/plain');
    await s.copy('table-files', src, dst);
    await expect(s.objectInfo('table-files', dst)).resolves.toMatchObject({ size: 5, mime: 'text/plain' });
    await expect(s.objectInfo('table-files', src)).resolves.toMatchObject({ size: 5 });
    expect((await s.readObject('table-files', dst, 100))?.bytes.toString()).toBe('hello');
    expect(readdirSync(join(root, '.tmp'))).toEqual([]);
  });
  test('the copy is independent: removing the source keeps the copy', async () => {
    const s = new LocalDiskStorage(env());
    await put(s, 'table-files', src, 'hello', 'text/plain');
    await s.copy('table-files', src, dst);
    await s.remove('table-files', [src]);
    expect((await s.readObject('table-files', dst, 100))?.bytes.toString()).toBe('hello');
  });
  test('create-only: an existing destination is refused and left intact', async () => {
    const s = new LocalDiskStorage(env());
    await put(s, 'table-files', src, 'hello', 'text/plain');
    await put(s, 'table-files', dst, 'other', 'text/csv');
    await expect(s.copy('table-files', src, dst)).rejects.toBeInstanceOf(ObjectExistsError);
    await expect(s.objectInfo('table-files', dst)).resolves.toMatchObject({ mime: 'text/csv' });
  });
  test('a missing source is an error, and nothing is created', async () => {
    const s = new LocalDiskStorage(env());
    await expect(s.copy('table-files', src, dst)).rejects.toThrow(/not found/);
    await expect(s.objectInfo('table-files', dst)).resolves.toBeNull();
  });
});

describe('[rows] inflow-imports sweeper', () => {
  test('sweepExpired deletes only objects older than the cutoff (by mtime), with sidecars', async () => {
    const s = new LocalDiskStorage(env());
    const old = importFilePath(WS, uuidv7(), 'old.csv');
    const fresh = importFilePath(WS, uuidv7(), 'fresh.csv');
    await put(s, 'inflow-imports', old, 'a', 'text/csv');
    await put(s, 'inflow-imports', fresh, 'b', 'text/csv');
    const eight = new Date(Date.now() - 8 * 86_400_000);
    utimesSync(join(root, 'inflow-imports', old), eight, eight);
    await expect(s.sweepExpired('inflow-imports', 7 * 86_400_000)).resolves.toBe(1);
    expect(await s.objectInfo('inflow-imports', old)).toBeNull();
    expect(existsSync(join(root, '.meta', 'inflow-imports', `${old}.json`))).toBe(false);
    expect(await s.objectInfo('inflow-imports', fresh)).not.toBeNull();
    await expect(s.sweepExpired('inflow-imports', 7 * 86_400_000)).resolves.toBe(0);
  });
  test('an empty or missing bucket is fine', async () => {
    await expect(new LocalDiskStorage(env()).sweepExpired('table-files', 1)).resolves.toBe(0);
  });
});

describe('[security] single-use tokens, preflight, publish race, orphan sweeps', () => {
  test('claimToken is create-only; releaseToken gives it back; each signed token has its own jti', async () => {
    const s = new LocalDiskStorage(env());
    await s.claimToken('jti-jti-jti-jti-0123');
    await expect(s.claimToken('jti-jti-jti-jti-0123')).rejects.toBeInstanceOf(TokenUsedError);
    await s.releaseToken('jti-jti-jti-jti-0123');
    await expect(s.claimToken('jti-jti-jti-jti-0123')).resolves.toBeUndefined();
    const p = tableFilePath(WS, T, R, 'a.txt');
    const a = await s.signedUploadUrl('table-files', p, { maxBytes: 1, mime: 'text/plain' });
    const b = await s.signedUploadUrl('table-files', p, { maxBytes: 1, mime: 'text/plain' });
    expect(s.verifyUpload(a.fields.token)?.jti).not.toBe(s.verifyUpload(b.fields.token)?.jti);
  });
  test('assertUploadable fails fast on an existing object or sidecar and on too little free space', async () => {
    const s = new LocalDiskStorage(env());
    const p = tableFilePath(WS, T, R, 'a.txt');
    await expect(s.assertUploadable('table-files', p, 10)).resolves.toBeUndefined();
    await expect(s.assertUploadable('table-files', p, Number.MAX_SAFE_INTEGER)).rejects.toBeInstanceOf(InsufficientSpaceError);
    await put(s, 'table-files', p, 'x');
    await expect(s.assertUploadable('table-files', p, 10)).rejects.toBeInstanceOf(ObjectExistsError);
    const q = tableFilePath(WS, T, R, 'b.txt');
    mkdirSync(join(root, '.meta', 'table-files', WS, T, R), { recursive: true });
    writeFileSync(join(root, '.meta', 'table-files', `${q}.json`), '{}');
    await expect(s.assertUploadable('table-files', q, 10)).rejects.toBeInstanceOf(ObjectExistsError);
  });
  test('publish survives parent directories pruned by concurrent removes: none fails with ENOENT', async () => {
    const s = new LocalDiskStorage(env());
    const p = tableFilePath(WS, T, R, 'a.txt');
    // many rounds of concurrent publish/remove cycles on one directory: each remove prunes the directory the others are about to publish into
    // (a prune can strike any number of times between a publisher's mkdir and link, so one retry is not enough)
    for (let round = 0; round < 40; round++) {
      await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const path = tableFilePath(WS, T, R, `f${i}.txt`);
          await put(s, 'table-files', path, 'x');
          await s.remove('table-files', [path]);
        }),
      );
    }
    await put(s, 'table-files', p, 'ok');
    expect(await s.objectInfo('table-files', p)).not.toBeNull();
  }, 30_000); // 800 publish/remove cycles: well over Jest's 5 s default on a loaded runner
  test('sweepTokens removes claims older than a day; sweepOrphanSidecars removes old sidecars without an object', async () => {
    const s = new LocalDiskStorage(env());
    await s.claimToken('old-old-old-old-0123');
    await s.claimToken('new-new-new-new-0123');
    const two = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(join(root, '.tokens', 'old-old-old-old-0123'), two, two);
    await s.sweepTokens(86_400_000);
    expect(readdirSync(join(root, '.tokens'))).toEqual(['new-new-new-new-0123']);

    const live = tableFilePath(WS, T, R, 'live.txt');
    await put(s, 'table-files', live, 'x');
    const orphan = tableFilePath(WS, T, R, 'orphan.txt');
    const fresh = tableFilePath(WS, T, R, 'fresh.txt');
    const side = (path: string): string => join(root, '.meta', 'table-files', `${path}.json`);
    writeFileSync(side(orphan), '{"mime":"text/plain"}');
    writeFileSync(side(fresh), '{"mime":"text/plain"}');
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(side(orphan), old, old);
    utimesSync(side(live), old, old); // old, but its object exists
    await expect(s.sweepOrphanSidecars(3_600_000)).resolves.toBe(1);
    expect(existsSync(join(root, '.meta', 'table-files', `${orphan}.json`))).toBe(false);
    expect(existsSync(join(root, '.meta', 'table-files', `${fresh}.json`))).toBe(true);
    expect(await s.objectInfo('table-files', live)).not.toBeNull();
  });
});

describe('[integrations] LocalDiskStorage.readObject', () => {
  const path = tableFilePath(WS, T, R, 'photo.jpg');

  test('returns the stored bytes and MIME type, whatever the byte values', async () => {
    const s = new LocalDiskStorage(env());
    const tmp = await s.newTempPath();
    const bytes = Buffer.from(Array.from({ length: 256 }, (_v, i) => i));
    writeFileSync(tmp, bytes, { mode: 0o600 });
    await s.publish('table-files', path, tmp, 'image/jpeg');
    rmSync(tmp, { force: true });
    const got = await s.readObject('table-files', path, 1024);
    expect(got?.mime).toBe('image/jpeg');
    expect(got?.bytes.equals(bytes)).toBe(true);
  });

  test('is null for a missing object, and refuses an object over the cap', async () => {
    const s = new LocalDiskStorage(env());
    expect(await s.readObject('table-files', path, 1024)).toBeNull();
    await put(s, 'table-files', path, 'x'.repeat(100), 'image/png');
    await expect(s.readObject('table-files', path, 99)).rejects.toThrow(ObjectTooLargeError);
    expect((await s.readObject('table-files', path, 100))?.bytes).toHaveLength(100);
  });

  test('refuses a traversing path', async () => {
    const s = new LocalDiskStorage(env());
    await expect(s.readObject('table-files', `${WS}/../../etc/passwd`, 1024)).rejects.toThrow();
  });

  test('refuses an invalid cap, and reads an empty object under a cap of 0', async () => {
    const s = new LocalDiskStorage(env());
    await put(s, 'table-files', path, '', 'image/png');
    expect((await s.readObject('table-files', path, 0))?.bytes).toHaveLength(0);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) await expect(s.readObject('table-files', path, bad)).rejects.toThrow(/maxBytes/);
  });

  test('refuses an object that is a symbolic link', async () => {
    const s = new LocalDiskStorage(env());
    const outside = mkdtempSync(join(tmpdir(), 'wb-outside-'));
    try {
      writeFileSync(join(outside, 'secret'), 'secret');
      await put(s, 'table-files', path, 'x', 'image/png');
      const file = join(root, 'table-files', path);
      rmSync(file);
      symlinkSync(join(outside, 'secret'), file);
      await expect(s.readObject('table-files', path, 1024)).rejects.toThrow();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('refuses a file that grew past the size it was measured at, instead of returning a truncated buffer', async () => {
    const s = new LocalDiskStorage(env());
    await put(s, 'table-files', path, 'x'.repeat(5), 'image/png');
    const real = s.openRead.bind(s);
    jest.spyOn(s, 'openRead').mockImplementation(async (b, p) => {
      const found = await real(b, p);
      return found && { ...found, info: { ...found.info, size: 3 } };
    });
    await expect(s.readObject('table-files', path, 10)).rejects.toThrow(/changed while/);
  });
});
