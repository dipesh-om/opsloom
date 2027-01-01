import { randomBytes, randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { DbService } from '../../db/db.service';
import { DevKekUnwrapper, NO_VERSION, rewrapDevDeks } from './dev-kek-rewrap';
import { dekAad } from './kek-provider';
import { LocalKekProvider } from './local-kek.provider';
import { DEV_LOCAL_KEK_HEX } from './local-key';
import { MemoryKeyStore } from './memory-key-store';
import { SecretBox } from './secret-box';

const tx = {} as Transaction<DB>;
const WS = randomUUID();
const WS2 = randomUUID();
const dev = () => new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'test');
const live = () => new LocalKekProvider(randomBytes(32), 'test');
const third = () => new LocalKekProvider(randomBytes(32), 'test');

/** A DbService stand-in: one callback per workspace, run on a placeholder transaction (the store is in memory). */
const fakeDb = (seen: string[] = [], store?: MemoryKeyStore): DbService =>
  ({
    withWorker: async (ws: string, _rid: string, fn: (t: Transaction<DB>) => Promise<unknown>) => {
      seen.push(ws);
      // with a store: rollback semantics (a throw restores the rows as they were)
      const snap = store && new Map([...store.keys].map(([k, rows]) => [k, rows.map((r) => ({ ...r, wrappedDek: Buffer.from(r.wrappedDek) }))]));
      try {
        return await fn(tx);
      } catch (e) {
        if (store && snap) store.keys = snap;
        throw e;
      }
    },
  }) as unknown as DbService;

async function seed(store: MemoryKeyStore, ws: string, kek: LocalKekProvider, version = 1): Promise<Buffer> {
  const dek = randomBytes(32);
  const w = await kek.wrap(dek, dekAad(ws, version));
  await store.create(tx, ws, version, w.wrapped, w.kekName);
  return dek;
}
const run = (o: { store: MemoryKeyStore; target: LocalKekProvider; workspaces: string[]; dryRun?: boolean; db?: DbService }) =>
  rewrapDevDeks({ db: o.db ?? fakeDb(), store: o.store, target: o.target, dev: new DevKekUnwrapper(), dryRun: o.dryRun ?? false, requestId: 'test', workspaces: o.workspaces });

describe('[security] rewrapDevDeks', () => {
  test('a multi-version workspace: retired and mixed dev/target DEKs, retiredAt preserved', async () => {
    const store = new MemoryKeyStore();
    const target = live();
    await seed(store, WS, dev(), 1);
    await seed(store, WS, target, 2);
    await seed(store, WS, dev(), 3);
    const retired = new Date('2026-01-02T03:04:05Z');
    (await store.get(tx, WS, 1))!.retiredAt = retired;
    const r = await run({ store, target, workspaces: [WS] });
    expect(r).toEqual({ workspaces: 1, rewrapped: 2, alreadyTarget: 1, failed: [] });
    for (const v of [1, 2, 3]) {
      const row = (await store.get(tx, WS, v))!;
      await expect(target.unwrap(row.wrappedDek, dekAad(WS, v), row.kekName)).resolves.toHaveLength(32);
    }
    expect((await store.get(tx, WS, 1))!.retiredAt).toEqual(retired);
    expect((await store.get(tx, WS, 3))!.retiredAt).toBeNull();
  });

  test('a write failure on the 2nd rewrap rolls the workspace back and reports every version', async () => {
    const store = new MemoryKeyStore();
    await seed(store, WS, dev(), 1);
    await seed(store, WS, dev(), 2);
    const before = (await store.list(tx, WS)).map((k) => k.wrappedDek.toString('hex'));
    const orig = store.rewrap.bind(store);
    let n = 0;
    store.rewrap = async (...a) => {
      if (++n === 2) throw new Error('disk full');
      return orig(...a);
    };
    const r = await run({ store, target: live(), workspaces: [WS], db: fakeDb([], store) });
    expect(r.rewrapped).toBe(0);
    expect(r.failed).toEqual([{ workspaceId: WS, version: 1 }, { workspaceId: WS, version: 2 }]);
    expect((await store.list(tx, WS)).map((k) => k.wrappedDek.toString('hex'))).toEqual(before);
  });

  test('a DEK changed by someone else after the plan fails the workspace and nothing is written', async () => {
    const store = new MemoryKeyStore();
    const target = live();
    await seed(store, WS, dev());
    const orig = store.list.bind(store);
    let calls = 0;
    store.list = async (t, ws) => {
      const l = await orig(t, ws);
      if (++calls === 2) l[0] = { ...l[0]!, wrappedDek: randomBytes(60) }; // the re-read differs
      return l;
    };
    const r = await run({ store, target, workspaces: [WS] });
    expect(r.failed).toEqual([{ workspaceId: WS, version: 1 }]);
    expect(store.calls.rewrap).toBe(0);
  });

  test('already-target DEKs stay counted when the workspace fails; a list error has no version', async () => {
    const store = new MemoryKeyStore();
    const target = live();
    await seed(store, WS, target, 1);
    await seed(store, WS, third(), 2);
    expect(await run({ store, target, workspaces: [WS] })).toMatchObject({ alreadyTarget: 1, failed: [{ workspaceId: WS, version: 2 }] });
    store.list = async () => { throw new Error('db gone'); };
    expect((await run({ store, target, workspaces: [WS2] })).failed).toEqual([{ workspaceId: WS2, version: NO_VERSION }]);
  });

  test('a broken dev unwrapper (self-test fails) refuses', async () => {
    const store = new MemoryKeyStore();
    const broken = { unwrap: async () => { throw new Error('nope'); } } as never;
    await expect(rewrapDevDeks({ db: fakeDb(), store, target: live(), dev: broken, dryRun: false, requestId: 't', workspaces: [WS] })).rejects.toThrow(/self-test failed/);
  });

  test('an inconclusive probe (not an authentication failure) refuses', async () => {
    const store = new MemoryKeyStore();
    const real = new DevKekUnwrapper();
    let n = 0;
    const flaky = { unwrap: async (w: Buffer, a: Buffer) => { if (++n === 1) return real.unwrap(w, a); throw new Error('io'); } } as never;
    await expect(rewrapDevDeks({ db: fakeDb(), store, target: live(), dev: flaky, dryRun: false, requestId: 't', workspaces: [WS] })).rejects.toThrow(/inconclusive/);
  });

  test('rewraps a DEK wrapped by the dev KEK even when kek_name equals the target name', async () => {
    const store = new MemoryKeyStore();
    const target = live();
    const dek = await seed(store, WS, dev());
    expect((await store.get(tx, WS, 1))!.kekName).toBe(await target.primaryName());
    const r = await run({ store, target, workspaces: [WS] });
    expect(r).toEqual({ workspaces: 1, rewrapped: 1, alreadyTarget: 0, failed: [] });
    const row = (await store.get(tx, WS, 1))!;
    expect((await target.unwrap(row.wrappedDek, dekAad(WS, 1), row.kekName)).equals(dek)).toBe(true);
    await expect(dev().unwrap(row.wrappedDek, dekAad(WS, 1), row.kekName)).rejects.toThrow();
  });

  test('leaves a DEK the target KEK already opens', async () => {
    const store = new MemoryKeyStore();
    const target = live();
    await seed(store, WS, target);
    const r = await run({ store, target, workspaces: [WS] });
    expect(r).toEqual({ workspaces: 1, rewrapped: 0, alreadyTarget: 1, failed: [] });
    expect(store.calls.rewrap).toBe(0);
  });

  test('reports a DEK neither key opens and changes nothing for that workspace', async () => {
    const store = new MemoryKeyStore();
    const target = live();
    await seed(store, WS, dev(), 1); // would be fine on its own
    await seed(store, WS, third(), 2); // neither key opens this one
    await seed(store, WS2, dev());
    const before = (await store.list(tx, WS)).map((k) => ({ ...k, wrappedDek: Buffer.from(k.wrappedDek) }));
    const r = await run({ store, target, workspaces: [WS, WS2] });
    expect(r.failed).toEqual([{ workspaceId: WS, version: 2 }]);
    expect(r.rewrapped).toBe(1); // WS2 still processed
    expect(r.workspaces).toBe(2);
    expect(await store.list(tx, WS)).toEqual(before);
    const ok = (await store.get(tx, WS2, 1))!;
    await expect(target.unwrap(ok.wrappedDek, dekAad(WS2, 1), ok.kekName)).resolves.toHaveLength(32);
  });

  test('a store failure in one workspace marks it failed and leaves the others', async () => {
    const store = new MemoryKeyStore();
    await seed(store, WS, dev());
    await seed(store, WS2, dev());
    const orig = store.rewrap.bind(store);
    store.rewrap = async (t, ws, ...a) => {
      if (ws === WS) throw new Error('boom');
      return orig(t, ws, ...a);
    };
    const r = await run({ store, target: live(), workspaces: [WS, WS2] });
    expect(r.failed).toEqual([{ workspaceId: WS, version: 1 }]);
    expect(r.rewrapped).toBe(1);
  });

  test('dry run changes nothing and counts what it would rewrap', async () => {
    const store = new MemoryKeyStore();
    const target = live();
    await seed(store, WS, dev());
    await seed(store, WS2, target);
    const before = (await store.get(tx, WS, 1))!.wrappedDek.toString('hex');
    const r = await run({ store, target, workspaces: [WS, WS2], dryRun: true });
    expect(r).toEqual({ workspaces: 2, rewrapped: 1, alreadyTarget: 1, failed: [] });
    expect(store.calls.rewrap).toBe(0);
    expect((await store.get(tx, WS, 1))!.wrappedDek.toString('hex')).toBe(before);
  });

  test('refuses when the target KEK is the dev key', async () => {
    const store = new MemoryKeyStore();
    await seed(store, WS, dev());
    await expect(run({ store, target: dev(), workspaces: [WS] })).rejects.toThrow('target KEK is the public dev key: refusing');
    expect(store.calls.rewrap).toBe(0);
    await expect(run({ store, target: dev(), workspaces: [WS], dryRun: true })).rejects.toThrow(/refusing/);
    await expect(run({ store, target: dev(), workspaces: [WS] })).rejects.not.toThrow(DEV_LOCAL_KEK_HEX);
  });

  test('refuses when the probe cannot tell (the target cannot wrap)', async () => {
    const store = new MemoryKeyStore();
    await seed(store, WS, dev());
    const broken = { kind: 'gcp-kms', wrap: async () => { throw new Error('kms down'); }, unwrap: async () => { throw new Error('x'); }, primaryName: async () => 'k' } as never;
    await expect(rewrapDevDeks({ db: fakeDb(), store, target: broken, dev: new DevKekUnwrapper(), dryRun: false, requestId: 't', workspaces: [WS] })).rejects.toThrow(/refusing/);
    expect(store.calls.rewrap).toBe(0);
  });

  test('errors and results carry no key bytes', async () => {
    const store = new MemoryKeyStore();
    await seed(store, WS, third());
    const r = await run({ store, target: live(), workspaces: [WS] });
    const text = JSON.stringify(r);
    expect(text).not.toContain(DEV_LOCAL_KEK_HEX);
    expect(text).not.toContain((await store.get(tx, WS, 1))!.wrappedDek.toString('hex'));
    expect(text).not.toContain((await store.get(tx, WS, 1))!.wrappedDek.toString('base64'));
  });

  test('a secret sealed under the dev KEK opens with the live KEK after the rewrap', async () => {
    const store = new MemoryKeyStore();
    const target = live();
    const id = randomUUID();
    const name = `connector:${WS}:c1`;
    const sealed = await new SecretBox(dev(), store).seal(tx, WS, name, id, 'fictional-api-token');
    await run({ store, target, workspaces: [WS] });
    expect(await new SecretBox(target, store).open(tx, WS, name, id, sealed)).toBe('fictional-api-token');
    await expect(new SecretBox(dev(), store).open(tx, WS, name, id, sealed)).rejects.toThrow();
  });
});
