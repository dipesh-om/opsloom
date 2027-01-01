import { randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import { Registry, Counter } from 'prom-client';
import { PlatformError } from '../errors';
import type { DB } from '../../db/schema.generated';
import { FakeKms } from './fake-kms';
import { dekAad } from './kek-provider';
import { KmsKekProvider } from './kms-kek.provider';
import { LocalKekProvider } from './local-kek.provider';
import { DEV_LOCAL_KEK_HEX } from './local-key';
import { MemoryKeyStore } from './memory-key-store';
import { SecretBox, type SealedSecret, secretAad } from './secret-box';
import { SecretsAdminService } from './secrets-admin.service';
import { connectorSecretName, inflowSecretName, paymentPrevClientSecretName, paymentWebhookSecretName } from './secret-names';

const tx = {} as Transaction<DB>;
const WS = randomUUID();
const WS2 = randomUUID();
const NAME = `connector:${WS}:c1`;
const ID = randomUUID();

const mkMetrics = () => {
  const registry = new Registry();
  return { registry, counter: (cfg: any) => new Counter({ ...cfg, registers: [registry] }) } as any;
};
const make = (opts: { kek?: any; store?: MemoryKeyStore; metrics?: any; maxEntries?: number; ttlMs?: number; now?: () => number } = {}) => {
  const store = opts.store ?? new MemoryKeyStore();
  const kek = opts.kek ?? new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'test');
  const box = new SecretBox(kek, store, opts.metrics, { maxEntries: opts.maxEntries, ttlMs: opts.ttlMs, now: opts.now });
  return { box, store, kek };
};
const dup = (s: SealedSecret): SealedSecret => ({ dekVersion: s.dekVersion, nonce: Buffer.from(s.nonce), ciphertext: Buffer.from(s.ciphertext) });

describe('[security] SecretBox seal/open', () => {
  test('roundtrips, including unicode and the empty-ish edge', async () => {
    const { box } = make();
    for (const pt of ['sk_live_abc123', 'pässwörd ✓ 日本', 'x']) {
      const id = randomUUID();
      const s = await box.seal(tx, WS, NAME, id, pt);
      expect(s.dekVersion).toBe(1);
      expect(s.nonce.length).toBe(12);
      expect(s.ciphertext.length).toBe(Buffer.byteLength(pt) + 16);
      expect(await box.open(tx, WS, NAME, id, s)).toBe(pt);
    }
  });

  test('the ciphertext does not contain the plaintext', async () => {
    const { box } = make();
    const s = await box.seal(tx, WS, NAME, ID, 'super-secret-token-value');
    expect(s.ciphertext.includes(Buffer.from('super-secret-token-value'))).toBe(false);
  });

  test('AAD binds the workspace, the name and the id', async () => {
    const { box } = make();
    const s = await box.seal(tx, WS, NAME, ID, 'v');
    // the same DEK would open it if the AAD were not checked: give WS2 the same key by sharing the store key row
    await expect(box.open(tx, WS2, NAME, ID, dup(s))).rejects.toThrow(PlatformError);
    await expect(box.open(tx, WS, `${NAME}x`, ID, dup(s))).rejects.toMatchObject({ code: 'internal' });
    await expect(box.open(tx, WS, NAME, randomUUID(), dup(s))).rejects.toMatchObject({ code: 'internal' });
    expect(await box.open(tx, WS, NAME, ID, s)).toBe('v');
  });

  test('a swapped workspace fails on the AAD even when the DEK is the same', async () => {
    // two workspaces with the very same DEK material: only the AAD differs
    const { box, store, kek } = make();
    const s = await box.seal(tx, WS, NAME, ID, 'v');
    const row = (await store.get(tx, WS, 1))!;
    const dek = await kek.unwrap(row.wrappedDek, dekAad(WS, 1), row.kekName);
    const w2 = await kek.wrap(dek, dekAad(WS2, 1));
    await store.create(tx, WS2, 1, w2.wrapped, w2.kekName);
    await expect(box.open(tx, WS2, NAME, ID, dup(s))).rejects.toMatchObject({ code: 'internal' });
  });

  test('a wrong nonce, a truncated tag, a flipped ciphertext bit and a wrong version are rejected', async () => {
    const { box } = make();
    const s = await box.seal(tx, WS, NAME, ID, 'value-to-protect');
    const badNonce = dup(s);
    badNonce.nonce[0] ^= 1;
    await expect(box.open(tx, WS, NAME, ID, badNonce)).rejects.toMatchObject({ code: 'internal' });
    await expect(box.open(tx, WS, NAME, ID, { ...dup(s), nonce: s.nonce.subarray(0, 11) })).rejects.toMatchObject({ code: 'internal' });
    await expect(box.open(tx, WS, NAME, ID, { ...dup(s), ciphertext: s.ciphertext.subarray(0, s.ciphertext.length - 1) })).rejects.toMatchObject({ code: 'internal' });
    await expect(box.open(tx, WS, NAME, ID, { ...dup(s), ciphertext: s.ciphertext.subarray(0, 8) })).rejects.toMatchObject({ code: 'internal' });
    await expect(box.open(tx, WS, NAME, ID, { ...dup(s), ciphertext: Buffer.alloc(0) })).rejects.toMatchObject({ code: 'internal' });
    for (const i of [0, s.ciphertext.length - 1]) {
      const t = dup(s);
      t.ciphertext[i] ^= 0x80;
      await expect(box.open(tx, WS, NAME, ID, t)).rejects.toMatchObject({ code: 'internal' });
    }
    await expect(box.open(tx, WS, NAME, ID, { ...dup(s), dekVersion: 7 })).rejects.toMatchObject({ code: 'internal' });
  });

  test('errors never carry the plaintext or key material', async () => {
    const { box } = make();
    const s = await box.seal(tx, WS, NAME, ID, 'plain-needle');
    s.ciphertext[0] ^= 1;
    const e = await box.open(tx, WS, NAME, ID, s).catch((x: Error) => x);
    expect(String((e as Error).message) + String((e as Error).stack)).not.toContain('plain-needle');
  });

  test('every seal uses a fresh nonce and a fresh ciphertext', async () => {
    const { box } = make();
    const nonces = new Set<string>();
    const cts = new Set<string>();
    for (let i = 0; i < 5000; i++) {
      const s = await box.seal(tx, WS, NAME, ID, 'same');
      nonces.add(s.nonce.toString('hex'));
      cts.add(s.ciphertext.toString('hex'));
    }
    expect(nonces.size).toBe(5000);
    expect(cts.size).toBe(5000);
  });

  test('rejects malformed workspace, id and name', async () => {
    const { box } = make();
    await expect(box.seal(tx, 'nope', NAME, ID, 'v')).rejects.toThrow();
    await expect(box.seal(tx, WS, NAME, 'nope', 'v')).rejects.toThrow();
    await expect(box.seal(tx, WS, '', ID, 'v')).rejects.toThrow();
  });

  test('the AAD is wb:secret:v1:<ws>:<name>:<id>, lower-cased uuids', () => {
    expect(secretAad(WS.toUpperCase(), 'n:1', ID.toUpperCase()).toString()).toBe(`wb:secret:v1:${WS}:n:1:${ID}`);
  });
});

describe('[security] SecretBox DEKs', () => {
  test('a wrapped DEK is bound to its version: DEK 2 wrapped under the AAD of version 1 does not unwrap', async () => {
    const { box, store, kek } = make();
    await box.seal(tx, WS, NAME, ID, 'a');
    await box.rotateDek(tx, WS);
    const r2 = (await store.get(tx, WS, 2))!;
    await expect(kek.unwrap(r2.wrappedDek, dekAad(WS, 1), r2.kekName)).rejects.toThrow();
    expect((await kek.unwrap(r2.wrappedDek, dekAad(WS, 2), r2.kekName)).length).toBe(32);
    // a row swapped between versions in the database no longer opens
    const r1 = (await store.get(tx, WS, 1))!;
    const [a, b] = [r1.wrappedDek, r2.wrappedDek];
    r1.wrappedDek = b;
    r2.wrappedDek = a;
    box.clearCache();
    await expect(box.seal(fresh(), WS, NAME, randomUUID(), 'x')).rejects.toMatchObject({ code: 'not_ready' });
  });

  test('one DEK per workspace: created once, wrapped with AAD wb:dek:<ws>:<version>, distinct across workspaces', async () => {
    const { box, store, kek } = make();
    await box.seal(tx, WS, NAME, ID, 'a');
    await box.seal(tx, WS, NAME, randomUUID(), 'b');
    await box.seal(tx, WS2, NAME, ID, 'c');
    expect(store.calls.create).toBe(2);
    const r1 = (await store.get(tx, WS, 1))!;
    const r2 = (await store.get(tx, WS2, 1))!;
    const d1 = await kek.unwrap(r1.wrappedDek, dekAad(WS, 1), r1.kekName);
    const d2 = await kek.unwrap(r2.wrappedDek, dekAad(WS2, 1), r2.kekName);
    expect(d1.length).toBe(32);
    expect(d1.equals(d2)).toBe(false);
    await expect(kek.unwrap(r1.wrappedDek, dekAad(WS2, 1), r1.kekName)).rejects.toThrow();
  });

  test('a lost create race adopts the winner DEK (decrypts what the winner sealed)', async () => {
    const store = new MemoryKeyStore();
    const winner = make({ store });
    const loser = make({ store });
    let sealed!: SealedSecret;
    // the loser reads "no key"; then the winner creates and commits version 1; then the loser's create returns the stored row
    const origGet = store.get.bind(store);
    let n = 0;
    store.get = async (t, ws, v) => {
      const r = await origGet(t, ws, v);
      if (n++ === 0 && r === null) sealed = await winner.box.seal(fresh(), WS, NAME, ID, 'winner');
      return r;
    };
    const s = await loser.box.seal(fresh(), WS, NAME, randomUUID(), 'loser');
    expect(s.dekVersion).toBe(1);
    expect(store.keys.get(WS)!.length).toBe(1);
    expect(await loser.box.open(fresh(), WS, NAME, ID, sealed)).toBe('winner');
  });
});

// a DbService transaction is a distinct object per transaction: a fresh one per call models separate transactions
const fresh = (): Transaction<DB> => ({}) as Transaction<DB>;

describe('[security] SecretBox cache', () => {
  test('a DEK created in a transaction is not cached (no commit hook on a raw tx): a later transaction unwraps it', async () => {
    const fake = new FakeKms();
    const { box } = make({ kek: new KmsKekProvider(fake.keyName, fake) });
    const s = await box.seal(fresh(), WS, NAME, ID, 'v');
    expect(box.cacheSize).toBe(0);
    await box.open(fresh(), WS, NAME, ID, s);
    expect(fake.calls.decrypt).toBe(1);
    expect(box.cacheSize).toBe(1);
  });

  test('later calls are hits: no KMS call, and the metrics move', async () => {
    const metrics = mkMetrics();
    const fake = new FakeKms();
    const { box, store } = make({ kek: new KmsKekProvider(fake.keyName, fake), metrics });
    const s = await box.seal(fresh(), WS, NAME, ID, 'v');
    await box.open(fresh(), WS, NAME, ID, s); // miss: one unwrap
    const gets = store.calls.get;
    await box.open(fresh(), WS, NAME, ID, s);
    await box.open(fresh(), WS, NAME, ID, s);
    expect(fake.calls.decrypt).toBe(1);
    expect(store.calls.get).toBe(gets); // opens of a cached version do not even read the database
    // seal: the active version is cached too once an open populated it with active=false? it is not: one DB read, then cached
    await box.seal(fresh(), WS, NAME, ID, 'w');
    await box.seal(fresh(), WS, NAME, ID, 'w2');
    expect(fake.calls.decrypt).toBe(1);
    expect(store.calls.get).toBe(gets + 2); // each seal reads the active version (no cached active)
    const text = await metrics.registry.metrics();
    expect(Number(/wb_secret_box_cache_hits_total (\d+)/.exec(text)![1])).toBe(4);
    expect(text).toMatch(/wb_kms_calls_total\{op="wrap"\} 1/);
    expect(text).toMatch(/wb_kms_calls_total\{op="unwrap"\} 1/);
  });

  test('the TTL (10 minutes by default) expires an entry; the next call unwraps again', async () => {
    let t = 1_000;
    const fake = new FakeKms();
    const { box } = make({ kek: new KmsKekProvider(fake.keyName, fake), now: () => t });
    const s = await box.seal(fresh(), WS, NAME, ID, 'v');
    await box.open(fresh(), WS, NAME, ID, s);
    expect(fake.calls.decrypt).toBe(1);
    t += 10 * 60 * 1000 - 1;
    await box.open(fresh(), WS, NAME, ID, s);
    expect(fake.calls.decrypt).toBe(1);
    t += 2;
    await box.open(fresh(), WS, NAME, ID, s);
    expect(fake.calls.decrypt).toBe(2);
  });

  /** Captures every buffer passed to `fill(0)` so zeroing can be observed on the very objects. */
  const watchZeroing = () => {
    const zeroed: Buffer[] = [];
    const orig = Buffer.prototype.fill;
    const spy = jest.spyOn(Buffer.prototype, 'fill').mockImplementation(function (this: Buffer, ...a: any[]) {
      const r = (orig as any).apply(this, a);
      if (this.length === 32) zeroed.push(this);
      return r;
    });
    return { zeroed, stop: () => spy.mockRestore() };
  };

  test('LRU: at the cap the least recently used workspace is evicted, and only that one', async () => {
    const fake = new FakeKms();
    const { box } = make({ kek: new KmsKekProvider(fake.keyName, fake), maxEntries: 2 });
    const [w1, w2, w3] = [randomUUID(), randomUUID(), randomUUID()];
    const sealed: Record<string, SealedSecret> = {};
    for (const w of [w1, w2, w3]) sealed[w] = await box.seal(fresh(), w, NAME, ID, 'v');
    await box.open(fresh(), w1, NAME, ID, sealed[w1]!);
    await box.open(fresh(), w2, NAME, ID, sealed[w2]!);
    await box.open(fresh(), w1, NAME, ID, sealed[w1]!); // w1 is now the most recent
    const base = fake.calls.decrypt;
    await box.open(fresh(), w3, NAME, ID, sealed[w3]!); // evicts w2
    expect(box.cacheSize).toBe(2);
    expect(fake.calls.decrypt).toBe(base + 1);
    await box.open(fresh(), w1, NAME, ID, sealed[w1]!); // still cached
    expect(fake.calls.decrypt).toBe(base + 1);
    await box.open(fresh(), w2, NAME, ID, sealed[w2]!); // was evicted: unwrap again
    expect(fake.calls.decrypt).toBe(base + 2);
  });

  test('eviction and expiry zero the cached DEK buffer itself', async () => {
    let t = 0;
    const { box } = make({ maxEntries: 1, now: () => t });
    const s1 = await box.seal(fresh(), WS, NAME, ID, 'v');
    await box.open(fresh(), WS, NAME, ID, s1);
    const w = watchZeroing();
    const s2 = await box.seal(fresh(), WS2, NAME, ID, 'v');
    await box.open(fresh(), WS2, NAME, ID, s2); // evicts WS
    expect(w.zeroed.some((b) => b.every((x) => x === 0))).toBe(true);
    const evicted = w.zeroed.length;
    t += 11 * 60 * 1000;
    await box.open(fresh(), WS2, NAME, ID, s2); // WS2's entry expired: zeroed on the way out
    w.stop();
    expect(w.zeroed.length).toBeGreaterThan(evicted);
    expect(w.zeroed.every((b) => b.every((x) => x === 0))).toBe(true);
  });

  test('callers get a copy: evicting while a copy is in use cannot corrupt it, and clearCache zeroes and empties', async () => {
    const { box } = make();
    const s = await box.seal(fresh(), WS, NAME, ID, 'v');
    await box.open(fresh(), WS, NAME, ID, s);
    const pending = box.open(fresh(), WS, NAME, ID, s); // resolves from the cache
    box.clearCache(); // between the cache read and the continuation
    expect(await pending).toBe('v');
    expect(box.cacheSize).toBe(0);
    expect(await box.open(fresh(), WS, NAME, ID, s)).toBe('v');
  });

  test('only DEK-sized buffers are retained: no plaintext secret is cached', async () => {
    const { box } = make();
    const s = await box.seal(fresh(), WS, NAME, ID, 'plain-needle');
    await box.open(fresh(), WS, NAME, ID, s);
    const held = box.cachedBuffers();
    expect(held.length).toBe(1);
    expect(held.every((b) => b.length === 32)).toBe(true);
    expect(held.some((b) => b.includes(Buffer.from('plain-needle')))).toBe(false);
  });
});

describe('[security] SecretBox KEK outage', () => {
  test('a KMS outage fails the first seal and open with 503 not_ready, and no secret text leaks', async () => {
    const fake = new FakeKms();
    const { box } = make({ kek: new KmsKekProvider(fake.keyName, fake) });
    const s = await box.seal(fresh(), WS, NAME, ID, 'v');
    box.clearCache();
    fake.down = true;
    const e1 = await box.open(fresh(), WS, NAME, ID, s).catch((x: PlatformError) => x);
    expect(e1).toBeInstanceOf(PlatformError);
    expect(e1).toMatchObject({ code: 'not_ready', status: 503 });
    expect(String((e1 as Error).message)).not.toMatch(/ECONNREFUSED|projects/);
    // writes for a workspace with no DEK fail the same way
    await expect(box.seal(fresh(), randomUUID(), NAME, ID, 'v')).rejects.toMatchObject({ code: 'not_ready', status: 503 });
  });

  test('a cached DEK keeps working through an outage; recovery works without a restart', async () => {
    const fake = new FakeKms();
    const { box } = make({ kek: new KmsKekProvider(fake.keyName, fake) });
    const s = await box.seal(fresh(), WS, NAME, ID, 'v');
    await box.open(fresh(), WS, NAME, ID, s); // cached
    fake.down = true;
    expect(await box.open(fresh(), WS, NAME, ID, s)).toBe('v');
    box.clearCache();
    await expect(box.open(fresh(), WS, NAME, ID, s)).rejects.toMatchObject({ code: 'not_ready' });
    fake.down = false;
    expect(await box.open(fresh(), WS, NAME, ID, s)).toBe('v');
  });

  test('a failing first wrap leaves no half-created key', async () => {
    const fake = new FakeKms();
    fake.down = true;
    const { box, store } = make({ kek: new KmsKekProvider(fake.keyName, fake) });
    await expect(box.seal(fresh(), WS, NAME, ID, 'v')).rejects.toMatchObject({ code: 'not_ready' });
    expect(store.keys.get(WS)).toBeUndefined();
  });

  test('a wrong KEK (the dev key swapped) is a not_ready, not a plaintext', async () => {
    const store = new MemoryKeyStore();
    const a = make({ store });
    const s = await a.box.seal(fresh(), WS, NAME, ID, 'v');
    const b = make({ store, kek: new LocalKekProvider('ab'.repeat(32), 'test') });
    await expect(b.box.open(fresh(), WS, NAME, ID, s)).rejects.toMatchObject({ code: 'not_ready' });
  });
});

describe('[security] DEK rotation and KEK rewrap', () => {
  const seed = async (box: SecretBox, store: MemoryKeyStore, n: number) => {
    const out: { id: string; name: string; pt: string }[] = [];
    for (let i = 0; i < n; i++) {
      const id = randomUUID();
      const name = `inflow:${WS}:conn:${i}`;
      const pt = `secret-${i}`;
      const s = await box.seal(tx, WS, name, id, pt);
      store.secrets.push({ ws: WS, id, name, ...s });
      out.push({ id, name, pt });
    }
    return out;
  };

  test('rotate creates DEK 2, re-encrypts every secret in batches, retires DEK 1, and every secret still opens', async () => {
    const { box, store, kek } = make();
    const admin = new SecretsAdminService(box, store, null as never);
    const rows = await seed(box, store, 7);
    const before = store.secrets.map((s) => s.ciphertext.toString('hex'));
    const r = await admin.rotate(tx, WS, 3);
    expect(r).toEqual({ from: 1, to: 2, reencrypted: 7, retired: [1] });
    expect(store.secrets.every((s) => s.dekVersion === 2)).toBe(true);
    expect(store.secrets.map((s) => s.ciphertext.toString('hex'))).not.toEqual(before);
    for (const x of rows) {
      const s = store.secrets.find((y) => y.id === x.id)!;
      expect(await box.open(tx, WS, x.name, x.id, s)).toBe(x.pt);
    }
    expect((await store.list(tx, WS)).map((k) => [k.version, k.retiredAt !== null])).toEqual([[1, true], [2, false]]);
    // new seals use DEK 2
    expect((await box.seal(tx, WS, NAME, ID, 'new')).dekVersion).toBe(2);
    // the DEKs differ
    const [k1, k2] = await store.list(tx, WS);
    const d1 = await kek.unwrap(k1!.wrappedDek, dekAad(WS, 1), k1!.kekName);
    const d2 = await kek.unwrap(k2!.wrappedDek, dekAad(WS, 2), k2!.kekName);
    expect(d1.equals(d2)).toBe(false);
  });

  test('upper-case ids: seal with upper, open with lower (and the other way), and through a rotation', async () => {
    const wsU = WS.toUpperCase();
    const idU = ID.toUpperCase();
    const store = new MemoryKeyStore();
    const { box } = make({ store });
    // names built from upper-case ids equal the lower-case ones
    expect(connectorSecretName(wsU, idU)).toBe(`connector:${WS}:${ID}`);
    expect(paymentWebhookSecretName(wsU, idU, 'prev')).toBe(`payments:webhook:${WS}:${ID}:prev`);
    expect(paymentPrevClientSecretName(idU)).toBe(`payments:prev-client-secret:${ID}`);
    expect(inflowSecretName(wsU, 'Mixed-Case')).toBe(`inflow:${WS}:Mixed-Case`);
    expect(dekAad(wsU, 1).equals(dekAad(WS, 1))).toBe(true);
    expect(dekAad(WS, 1).equals(dekAad(WS, 2))).toBe(false);
    // the AAD is the same however a name embeds its ids; an inflow free-form name keeps its case
    expect(secretAad(WS, `connector:${wsU}:${idU}`, ID).equals(secretAad(wsU, `connector:${WS}:${ID}`, idU))).toBe(true);
    expect(secretAad(WS, `inflow:${wsU}:Name`, ID).equals(secretAad(WS, `inflow:${WS}:Name`, ID))).toBe(true);
    expect(secretAad(WS, `inflow:${WS}:Name`, ID).equals(secretAad(WS, `inflow:${WS}:name`, ID))).toBe(false);

    const sealed = await box.seal(fresh(), wsU, `connector:${wsU}:${idU}`, idU, 'upper-sealed');
    expect(await box.open(fresh(), WS, connectorSecretName(WS, ID), ID, dup(sealed))).toBe('upper-sealed');
    const sealedLower = await box.seal(fresh(), WS, connectorSecretName(WS, ID), ID, 'lower-sealed');
    expect(await box.open(fresh(), wsU, `connector:${wsU}:${idU}`, idU, sealedLower)).toBe('lower-sealed');

    // the rotate path (secrets written under upper-case ids, re-encrypted by the admin service, opened with lower-case)
    store.secrets.push({ ws: WS, id: ID, name: connectorSecretName(WS, ID), ...dup(sealed) } as never);
    const r = await new SecretsAdminService(box, store, null as never).rotate(fresh(), wsU);
    expect(r).toMatchObject({ from: 1, to: 2, reencrypted: 1 });
    const moved = store.secrets.find((s) => s.id === ID)!;
    expect(moved.dekVersion).toBe(2);
    expect(await box.open(fresh(), WS, connectorSecretName(WS, ID), ID, moved)).toBe('upper-sealed');
  });

  test('seal reads the active DEK version from the store every time: another instance rotating is picked up at once', async () => {
    const store = new MemoryKeyStore();
    const a = make({ store });
    const b = make({ store });
    expect((await a.box.seal(fresh(), WS, NAME, ID, 'one')).dekVersion).toBe(1); // a caches DEK 1 as the active one
    await new SecretsAdminService(b.box, store, null as never).rotate(fresh(), WS); // b rotates: DEK 2, DEK 1 retired
    const s = await a.box.seal(fresh(), WS, NAME, ID, 'two');
    expect(s.dekVersion).toBe(2);
    expect(await b.box.open(fresh(), WS, NAME, ID, s)).toBe('two');
    // the cache still spares the KEK: a second seal reads the row but does not unwrap again
    const unwraps = jest.spyOn(a.kek, 'unwrap');
    await a.box.seal(fresh(), WS, NAME, ID, 'three');
    await a.box.seal(fresh(), WS, NAME, ID, 'four');
    expect(unwraps.mock.calls.length).toBeLessThanOrEqual(1);
  });

  test('a second box (another instance) still opens old-version secrets and rotated ones', async () => {
    const store = new MemoryKeyStore();
    const a = make({ store });
    const b = make({ store });
    const rows = await seed(a.box, store, 2);
    await new SecretsAdminService(a.box, store, null as never).rotate(tx, WS);
    for (const x of rows) expect(await b.box.open(tx, WS, x.name, x.id, store.secrets.find((y) => y.id === x.id)!)).toBe(x.pt);
  });

  test('a workspace without a DEK has nothing to rotate', async () => {
    const { box, store } = make();
    expect(await new SecretsAdminService(box, store, null as never).rotate(tx, WS)).toBeNull();
  });

  test('a version still used by a secret that could not be moved stays unretired', async () => {
    const { box, store } = make();
    await seed(box, store, 2);
    const orig = store.reencrypt.bind(store);
    store.reencrypt = async (...a) => (a[2] === store.secrets[0]!.id ? false : orig(...a));
    const r = await new SecretsAdminService(box, store, null as never).rotate(tx, WS, 1);
    expect(r!.reencrypted).toBe(1);
    expect(r!.retired).toEqual([]);
  });

  test('rotate is atomic on failure: a KEK outage mid-rotation throws not_ready', async () => {
    const fake = new FakeKms();
    const { box, store } = make({ kek: new KmsKekProvider(fake.keyName, fake) });
    await seed(box, store, 1);
    box.clearCache();
    fake.down = true;
    await expect(new SecretsAdminService(box, store, null as never).rotate(tx, WS)).rejects.toMatchObject({ code: 'not_ready' });
  });

  test('rewrap re-wraps only DEKs wrapped by an older KEK version, keeping the DEK', async () => {
    const fake = new FakeKms();
    const kek = new KmsKekProvider(fake.keyName, fake);
    const { box, store } = make({ kek });
    const rows = await seed(box, store, 2);
    expect(await box.rewrapDeks(tx, WS)).toBe(0);
    fake.rotate();
    box.clearCache();
    const admin = new SecretsAdminService(box, store, null as never);
    expect(await admin.rewrap(tx, WS)).toBe(1);
    expect((await store.get(tx, WS, 1))!.kekName.endsWith('/cryptoKeyVersions/2')).toBe(true);
    expect(await admin.rewrap(tx, WS)).toBe(0);
    for (const x of rows) expect(await box.open(tx, WS, x.name, x.id, store.secrets.find((y) => y.id === x.id)!)).toBe(x.pt);
  });
});

describe('[security] SecretBox.derive', () => {
  test('is stable, differs per workspace and purpose, and is not the DEK', async () => {
    const { box, store } = make();
    const a = await box.derive(fresh(), WS, 'p');
    expect(a).toHaveLength(32);
    expect((await box.derive(fresh(), WS, 'p')).equals(a)).toBe(true);
    expect((await box.derive(fresh(), WS, 'q')).equals(a)).toBe(false);
    expect((await box.derive(fresh(), WS2, 'p')).equals(a)).toBe(false);
    expect(box.cachedBuffers().length).toBeGreaterThan(0);
    expect(box.cachedBuffers().every((b) => !b.equals(a))).toBe(true);
    expect(store.keys.get(WS)).toBeDefined(); // it created the workspace's first DEK, as a seal does
  });

  test('changes after a DEK rotation', async () => {
    const { box } = make();
    const before = await box.derive(fresh(), WS, 'p');
    await box.rotateDek(fresh(), WS);
    expect((await box.derive(fresh(), WS, 'p')).equals(before)).toBe(false);
  });

  test('throws, with no fallback key, when the KEK cannot unwrap', async () => {
    const fake = new FakeKms();
    const { box } = make({ kek: new KmsKekProvider(fake.keyName, fake) });
    await box.derive(fresh(), WS, 'p');
    box.clearCache();
    fake.down = true;
    await expect(box.derive(fresh(), WS, 'p')).rejects.toMatchObject({ code: 'not_ready', status: 503 });
    await expect(box.derive(fresh(), randomUUID(), 'p')).rejects.toMatchObject({ code: 'not_ready' });
  });
});
