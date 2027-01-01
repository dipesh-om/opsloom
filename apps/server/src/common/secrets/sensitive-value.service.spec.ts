import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { PlatformError } from '../errors';
import { FakeKms } from './fake-kms';
import { KmsKekProvider } from './kms-kek.provider';
import { LocalKekProvider } from './local-kek.provider';
import { DEV_LOCAL_KEK_HEX } from './local-key';
import { MemoryKeyStore } from './memory-key-store';
import { SecretBox, secretAad } from './secret-box';
import { sensitiveValueName } from './secret-names';
import { SecretsAdminService } from './secrets-admin.service';
import { MAX_SENSITIVE_VALUE_BYTES, MemorySensitiveStore, SensitiveValueService } from './sensitive-value.service';

const tx = {} as Transaction<DB>;
const fresh = (): Transaction<DB> => ({}) as Transaction<DB>;
const WS = randomUUID();
const WS2 = randomUUID();
// a made-up 12-digit string: it is only ever used as an opaque value here
const VALUE = '123412341234';

const make = () => {
  const keys = new MemoryKeyStore();
  const box = new SecretBox(new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'test'), keys);
  const store = new MemorySensitiveStore();
  return { svc: new SensitiveValueService(box, store), box, store, keys };
};

describe('[security] SensitiveValueService (SP-CB-01 slice 1)', () => {
  test('write returns a token; unmask returns the value; the store holds ciphertext only', async () => {
    const { svc, store } = make();
    const token = await svc.write(tx, WS, VALUE);
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    expect(token).not.toContain(VALUE);
    expect(await svc.unmask(tx, WS, token)).toBe(VALUE);
    const row = store.rows.get(`${WS}:${token}`)!;
    expect(row.ciphertext.includes(Buffer.from(VALUE))).toBe(false);
    expect(row.nonce.length).toBe(12);
  });

  test('each write gets a new token and a fresh nonce, even for the same value', async () => {
    const { svc, store } = make();
    const a = await svc.write(tx, WS, VALUE);
    const b = await svc.write(tx, WS, VALUE);
    expect(a).not.toBe(b);
    expect(store.rows.get(`${WS}:${a}`)!.nonce.equals(store.rows.get(`${WS}:${b}`)!.nonce)).toBe(false);
  });

  test('unmask of an unknown token, or one of another workspace, is null', async () => {
    const { svc } = make();
    const token = await svc.write(tx, WS, VALUE);
    expect(await svc.unmask(tx, WS, randomUUID())).toBeNull();
    expect(await svc.unmask(tx, WS2, token)).toBeNull();
  });

  test('a ciphertext copied to another token or workspace does not open', async () => {
    const { svc, store } = make();
    const token = await svc.write(tx, WS, VALUE);
    const other = randomUUID();
    store.rows.set(`${WS}:${other}`, { ...store.rows.get(`${WS}:${token}`)! });
    await expect(svc.unmask(tx, WS, other)).rejects.toMatchObject({ code: 'internal' });
    store.rows.set(`${WS2}:${token}`, { ...store.rows.get(`${WS}:${token}`)! });
    await expect(svc.unmask(tx, WS2, token)).rejects.toThrow(PlatformError);
  });

  test('replace seals a new token and deletes the old one; replace(null) just writes', async () => {
    const { svc, store } = make();
    const t1 = await svc.write(tx, WS, VALUE);
    const t2 = await svc.replace(tx, WS, t1, '432143214321');
    expect(t2).not.toBe(t1);
    expect(store.rows.has(`${WS}:${t1}`)).toBe(false);
    expect(await svc.unmask(tx, WS, t2)).toBe('432143214321');
    expect(store.rows.size).toBe(1);
    const t3 = await svc.replace(tx, WS, null, VALUE);
    expect(await svc.unmask(tx, WS, t3)).toBe(VALUE);
  });

  test('delete removes the value; deleting twice is a no-op', async () => {
    const { svc } = make();
    const t = await svc.write(tx, WS, VALUE);
    await svc.delete(tx, WS, t);
    expect(await svc.unmask(tx, WS, t)).toBeNull();
    await expect(svc.delete(tx, WS, t)).resolves.toBeUndefined();
  });

  test('the name is workspace- and token-bound and spelling-independent (AAD)', () => {
    const t = randomUUID();
    expect(sensitiveValueName(WS.toUpperCase(), t.toUpperCase())).toBe(`sv:${WS}:${t}`);
    expect(secretAad(WS, `sv:${WS.toUpperCase()}:${t.toUpperCase()}`, t).equals(secretAad(WS, `sv:${WS}:${t}`, t))).toBe(true);
  });

  test('a KEK outage fails the write closed and stores nothing', async () => {
    const keys = new MemoryKeyStore();
    const broken = { kind: 'local', wrap: async () => { throw new Error('kms down'); }, unwrap: async () => { throw new Error('kms down'); }, primaryName: async () => 'x' } as any;
    const store = new MemorySensitiveStore();
    const svc = new SensitiveValueService(new SecretBox(broken, keys), store);
    await expect(svc.write(tx, WS, VALUE)).rejects.toMatchObject({ code: 'not_ready' });
    expect(store.rows.size).toBe(0);
  });

  test('nothing the service does leaks the value: no log line, no console output, no error text, stack or cause', async () => {
    const logs: string[] = [];
    const grab = (...a: unknown[]) => void logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    const spies = [
      ...(['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(grab)),
      ...(['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(grab)),
    ];
    try {
      const { svc, store } = make();
      const errors: unknown[] = [];
      const t = await svc.write(tx, WS, VALUE);
      await svc.unmask(tx, WS, t);
      await svc.write(tx, WS, '').catch((e: unknown) => errors.push(e));
      await svc.write(tx, WS, VALUE.repeat(500)).catch((e: unknown) => errors.push(e));
      const row = store.rows.get(`${WS}:${t}`)!;
      row.ciphertext = Buffer.from(row.ciphertext.map((b) => b ^ 1));
      await svc.unmask(tx, WS, t).catch((e: unknown) => errors.push(e));
      const broken = new SensitiveValueService(new SecretBox({ kind: 'local', wrap: async () => { throw new Error(`kms ${VALUE}`); }, unwrap: async () => { throw new Error(`kms ${VALUE}`); }, primaryName: async () => 'x' } as never, new MemoryKeyStore()), new MemorySensitiveStore());
      await broken.write(tx, WS, VALUE).catch((e: unknown) => errors.push(e));
      expect(errors).toHaveLength(4);
      const seen = [...logs, ...errors.map((e) => `${(e as Error).message}\n${(e as Error).stack}\n${JSON.stringify(e)}\n${String((e as { cause?: unknown }).cause)}`)].join('\n');
      expect(seen).not.toContain(VALUE);
      expect(seen).not.toMatch(/\d{12}/);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  test('a tampered nonce, tag or body does not open; the failure is the same `internal` and reveals nothing', async () => {
    const { svc, store } = make();
    const t = await svc.write(tx, WS, VALUE);
    const good = store.rows.get(`${WS}:${t}`)!;
    const flip = (b: Buffer, i: number) => Buffer.from(b.map((x, j) => (j === i ? x ^ 0x80 : x)));
    for (const bad of [
      { ...good, nonce: flip(good.nonce, 0) },
      { ...good, ciphertext: flip(good.ciphertext, 0) },
      { ...good, ciphertext: flip(good.ciphertext, good.ciphertext.length - 1) },
      { ...good, ciphertext: good.ciphertext.subarray(0, good.ciphertext.length - 1) },
      { ...good, nonce: good.nonce.subarray(0, 11) },
    ]) {
      store.rows.set(`${WS}:${t}`, bad);
      await expect(svc.unmask(tx, WS, t)).rejects.toMatchObject({ code: 'internal' });
    }
  });

  test('an unknown or non-integer DEK version does not open', async () => {
    const { svc, store } = make();
    const t = await svc.write(tx, WS, VALUE);
    const good = store.rows.get(`${WS}:${t}`)!;
    for (const dekVersion of [99, 0, -1, 1.5, Number.NaN]) {
      store.rows.set(`${WS}:${t}`, { ...good, dekVersion });
      await expect(svc.unmask(tx, WS, t)).rejects.toMatchObject({ code: 'internal' });
    }
  });

  test('a KEK outage on unmask is a 503 not_ready (the cache is cold)', async () => {
    const keys = new MemoryKeyStore();
    const store = new MemorySensitiveStore();
    const kek = new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'test');
    const t = await new SensitiveValueService(new SecretBox(kek, keys), store).write(tx, WS, VALUE);
    const down = { kind: 'local', wrap: kek.wrap.bind(kek), primaryName: () => kek.primaryName(), unwrap: async () => { throw new Error('kms down'); } } as never;
    await expect(new SensitiveValueService(new SecretBox(down, keys), store).unmask(tx, WS, t)).rejects.toMatchObject({ code: 'not_ready' });
  });

  test('SecretsAdminService.rotate re-encrypts sv: rows with the others, retires DEK 1, and every value still opens', async () => {
    const keys = new MemoryKeyStore();
    const box = new SecretBox(new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'test'), keys);
    const svc = new SensitiveValueService(box, new MemorySensitiveStore(keys));
    const values = ['111111111111', 'two', 'ü日本'];
    const tokens: string[] = [];
    for (const v of values) tokens.push(await svc.write(tx, WS, v));
    const other = await svc.write(tx, WS2, 'other workspace');
    const r = await new SecretsAdminService(box, keys, null as never).rotate(tx, WS, 2);
    expect(r).toEqual({ from: 1, to: 2, reencrypted: 3, retired: [1] });
    expect(keys.secrets.filter((s) => s.ws === WS).every((s) => s.dekVersion === 2)).toBe(true);
    expect(keys.secrets.find((s) => s.id === other)!.dekVersion).toBe(1); // another workspace is untouched
    for (const [i, t] of tokens.entries()) expect(await svc.unmask(tx, WS, t)).toBe(values[i]);
  });

  test('rewrap then unmask: a DEK moved to a new KEK version still opens the values', async () => {
    const fake = new FakeKms();
    const keys = new MemoryKeyStore();
    const box = new SecretBox(new KmsKekProvider(fake.keyName, fake), keys);
    const store = new MemorySensitiveStore();
    const svc = new SensitiveValueService(box, store);
    const t = await svc.write(fresh(), WS, VALUE);
    fake.rotate();
    box.clearCache();
    expect(await new SecretsAdminService(box, keys, null as never).rewrap(fresh(), WS)).toBe(1);
    expect((await keys.get(fresh(), WS, 1))!.kekName.endsWith('/cryptoKeyVersions/2')).toBe(true);
    box.clearCache();
    expect(await svc.unmask(fresh(), WS, t)).toBe(VALUE);
  });

  test('the unwrapped DEK is held only in the cache, and clearing it zeroes the buffers', async () => {
    const { svc, box } = make();
    const t = await svc.write(fresh(), WS, VALUE); // a DEK made in a raw tx is not cached
    await svc.unmask(fresh(), WS, t); // a later tx unwraps it and caches it
    const held = box.cachedBuffers();
    expect(held.length).toBeGreaterThan(0);
    box.clearCache();
    expect(held.every((b) => b.every((x) => x === 0))).toBe(true);
    expect(box.cacheSize).toBe(0);
  });

  test('boundary values round-trip: one character, unicode, exactly the cap; empty and over the cap are refused without echoing', async () => {
    const { svc, store } = make();
    for (const v of ['x', 'ü日本🙂', 'a'.repeat(MAX_SENSITIVE_VALUE_BYTES), ' padded ']) {
      expect(await svc.unmask(tx, WS, await svc.write(tx, WS, v))).toBe(v);
    }
    const n = store.rows.size;
    const secretish = 'z'.repeat(MAX_SENSITIVE_VALUE_BYTES + 1);
    const empty = await svc.write(tx, WS, '').catch((e: unknown) => e);
    const big = await svc.write(tx, WS, secretish).catch((e: unknown) => e);
    expect(empty).toMatchObject({ code: 'validation_failed' });
    expect(big).toMatchObject({ code: 'validation_failed' });
    expect(String((big as Error).message)).not.toContain('zzzz');
    expect(store.rows.size).toBe(n); // nothing stored
  });

  test('a rotated DEK still opens old values and seals new ones under the new version', async () => {
    const { svc, box, store } = make();
    const t1 = await svc.write(tx, WS, VALUE);
    await box.rotateDek(tx, WS);
    const t2 = await svc.write(tx, WS, '999999999999');
    expect(store.rows.get(`${WS}:${t1}`)!.dekVersion).toBe(1);
    expect(store.rows.get(`${WS}:${t2}`)!.dekVersion).toBe(2);
    expect(await svc.unmask(tx, WS, t1)).toBe(VALUE);
  });
});
