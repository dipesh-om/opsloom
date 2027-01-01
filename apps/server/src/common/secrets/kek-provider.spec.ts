import { randomBytes } from 'node:crypto';
import { crc32c } from './crc32c';
import { dekAad } from './kek-provider';
import { FakeKms } from './fake-kms';
import { KmsKekProvider } from './kms-kek.provider';
import { LocalKekProvider } from './local-kek.provider';
import { DEV_LOCAL_KEK_HEX } from './local-key';

const WS = '11111111-1111-4111-8111-111111111111';
const WS2 = '22222222-2222-4222-8222-222222222222';

describe('[security] crc32c', () => {
  test('the standard check value', () => expect(crc32c(Buffer.from('123456789'))).toBe(0xe3069283));
});

describe('[security] LocalKekProvider', () => {
  const kek = new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'test');
  test('wraps and unwraps with the AAD', async () => {
    const dek = randomBytes(32);
    const w = await kek.wrap(dek, dekAad(WS, 1));
    expect(w.kekName).toBe('local:v1');
    expect(w.wrapped.length).toBe(12 + 32 + 16);
    expect((await kek.unwrap(w.wrapped, dekAad(WS, 1), w.kekName)).equals(dek)).toBe(true);
  });
  test('a different workspace AAD, a tampered blob and a foreign kek name fail', async () => {
    const w = await kek.wrap(randomBytes(32), dekAad(WS, 1));
    await expect(kek.unwrap(w.wrapped, dekAad(WS2, 1), w.kekName)).rejects.toThrow();
    const bad = Buffer.from(w.wrapped);
    bad[20] ^= 1;
    await expect(kek.unwrap(bad, dekAad(WS, 1), w.kekName)).rejects.toThrow();
    await expect(kek.unwrap(w.wrapped, dekAad(WS, 1), 'projects/p/x/cryptoKeyVersions/1')).rejects.toThrow();
    await expect(kek.unwrap(w.wrapped.subarray(0, 20), dekAad(WS, 1), w.kekName)).rejects.toThrow();
  });
  test('each wrap uses a fresh nonce', async () => {
    const dek = randomBytes(32);
    const a = await kek.wrap(dek, dekAad(WS, 1));
    const b = await kek.wrap(dek, dekAad(WS, 1));
    expect(a.wrapped.equals(b.wrapped)).toBe(false);
  });
  test('allowProduction=true lets it be constructed in production; false or omitted still refuses', () => {
    expect(() => new LocalKekProvider('ab'.repeat(32), 'production', true)).not.toThrow();
    expect(() => new LocalKekProvider('ab'.repeat(32), 'production', false)).toThrow(/production/);
  });
  test('refuses to be constructed when NODE_ENV=production', () => {
    expect(() => new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'production')).toThrow(/production/);
    const prev = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = 'production';
    try {
      expect(() => new LocalKekProvider(DEV_LOCAL_KEK_HEX)).toThrow(/production/);
    } finally {
      (process.env as Record<string, string>).NODE_ENV = prev!;
    }
  });
  test('rejects a key that is not 32 bytes', () => {
    expect(() => new LocalKekProvider('abcd', 'test')).toThrow(/32 bytes/);
    expect(() => new LocalKekProvider(Buffer.alloc(16), 'test')).toThrow(/32 bytes/);
  });
});

describe('[security] KmsKekProvider (mock client)', () => {
  const make = () => {
    const fake = new FakeKms();
    return { fake, kek: new KmsKekProvider(fake.keyName, fake) };
  };
  test('wraps with AAD wb:dek:<ws>:<version> and CRCs, stamps the key version, unwraps', async () => {
    const { fake, kek } = make();
    const spy = jest.spyOn(fake, 'encrypt');
    const dek = randomBytes(32);
    const w = await kek.wrap(dek, dekAad(WS, 1));
    const req = spy.mock.calls[0]![0] as Record<string, any>;
    expect(req.name).toBe(fake.keyName);
    expect((req.additionalAuthenticatedData as Buffer).toString()).toBe(`wb:dek:${WS}:1`);
    expect(req.plaintextCrc32c.value).toBe(crc32c(dek));
    expect(w.kekName).toBe(`${fake.keyName}/cryptoKeyVersions/1`);
    expect((await kek.unwrap(w.wrapped, dekAad(WS, 1), w.kekName)).equals(dek)).toBe(true);
  });
  test('unwrap with the wrong workspace AAD fails', async () => {
    const { kek } = make();
    const w = await kek.wrap(randomBytes(32), dekAad(WS, 1));
    await expect(kek.unwrap(w.wrapped, dekAad(WS2, 1), w.kekName)).rejects.toThrow('kms decrypt failed');
  });
  test('after a KMS rotation old wraps still unwrap and primaryName moves on', async () => {
    const { fake, kek } = make();
    const dek = randomBytes(32);
    const w = await kek.wrap(dek, dekAad(WS, 1));
    fake.rotate();
    expect(await kek.primaryName()).toBe(`${fake.keyName}/cryptoKeyVersions/2`);
    expect((await kek.unwrap(w.wrapped, dekAad(WS, 1), w.kekName)).equals(dek)).toBe(true);
    expect((await kek.wrap(dek, dekAad(WS, 1))).kekName).toBe(`${fake.keyName}/cryptoKeyVersions/2`);
  });
  test('primaryName needs only encrypt (no cryptoKeys.get): it reads the version from an encrypt response, uncached', async () => {
    const { fake, kek } = make();
    expect(await kek.primaryName()).toBe(`${fake.keyName}/cryptoKeyVersions/1`);
    fake.rotate();
    expect(await kek.primaryName()).toBe(`${fake.keyName}/cryptoKeyVersions/2`);
    expect((fake as unknown as Record<string, unknown>).getCryptoKey).toBeUndefined();
  });
  test('upper-case workspace ids wrap with the same AAD as lower-case ones', async () => {
    const { kek } = make();
    const dek = randomBytes(32);
    const w = await kek.wrap(dek, dekAad(WS.toUpperCase(), 1));
    expect((await kek.unwrap(w.wrapped, dekAad(WS, 1), w.kekName)).equals(dek)).toBe(true);
  });
  test('an outage fails every call without leaking the client message', async () => {
    const { fake, kek } = make();
    const w = await kek.wrap(randomBytes(32), dekAad(WS, 1));
    fake.down = true;
    for (const p of [kek.wrap(randomBytes(32), dekAad(WS, 1)), kek.unwrap(w.wrapped, dekAad(WS, 1), w.kekName), kek.primaryName()]) {
      await expect(p).rejects.toThrow(/^kms (encrypt|decrypt) failed$/);
    }
  });
  test('a response failing its CRC32C check is refused', async () => {
    const { fake, kek } = make();
    const w = await kek.wrap(randomBytes(32), dekAad(WS, 1));
    fake.corruptCrc = true;
    await expect(kek.wrap(randomBytes(32), dekAad(WS, 1))).rejects.toThrow(/integrity/);
    await expect(kek.unwrap(w.wrapped, dekAad(WS, 1), w.kekName)).rejects.toThrow(/integrity/);
  });
  test('refuses a DEK wrapped by another key', async () => {
    const { kek } = make();
    await expect(kek.unwrap(randomBytes(40), dekAad(WS, 1), 'projects/p/locations/l/keyRings/r/cryptoKeys/other/cryptoKeyVersions/1')).rejects.toThrow(/configured key/);
  });
});
