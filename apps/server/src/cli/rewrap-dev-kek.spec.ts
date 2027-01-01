import { randomBytes, randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import { MODULE_METADATA } from '@nestjs/common/constants';
import type { DB } from '../db/schema.generated';
import type { DbService } from '../db/db.service';
import { dekAad } from '../common/secrets/kek-provider';
import { LocalKekProvider } from '../common/secrets/local-kek.provider';
import { DEV_LOCAL_KEK_HEX } from '../common/secrets/local-key';
import { MemoryKeyStore } from '../common/secrets/memory-key-store';
import { BullmqRunner } from '../modules/jobs/bullmq-runner';
import { OutboxRelay } from '../modules/jobs/outbox-relay';
import { SystemSchedulers } from '../modules/jobs/system-schedulers';
import { SecretsRewrapConsumer } from '../common/secrets/secrets-rewrap.consumer';
import { SecretsModule } from '../common/secrets/secrets.module';
import { DbModule } from '../db/db.module';
import { EnvModule } from '../config/env';
import { AppModule } from '../app.module';
import { RewrapCliModule } from './rewrap-dev-kek.module';
import { runCli } from './rewrap-dev-kek.run';

const tx = {} as Transaction<DB>;
const WS = randomUUID();
const db = { withWorker: async (_w: string, _r: string, fn: (t: Transaction<DB>) => Promise<unknown>) => fn(tx) } as unknown as DbService;
const kek = (hex?: string) => new LocalKekProvider(hex ?? randomBytes(32), 'test');

async function deps(opts: { dev?: boolean; foreign?: boolean } = {}) {
  const store = new MemoryKeyStore();
  const target = kek();
  const w = await (opts.foreign ? kek() : kek(DEV_LOCAL_KEK_HEX)).wrap(randomBytes(32), dekAad(WS, 1));
  await store.create(tx, WS, 1, w.wrapped, w.kekName);
  return { store, target, d: { listWorkspaces: async () => [WS], db, store, target } };
}

describe('[security] rewrap-dev-kek CLI', () => {
  test('the module graph holds none of the workers, relay, schedulers or the rewrap consumer', () => {
    const seen = new Set<unknown>();
    const walk = (m: unknown): unknown[] => {
      if (seen.has(m)) return [];
      seen.add(m);
      const imports = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, m as object) ?? []) as unknown[];
      const providers = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, m as object) ?? []) as unknown[];
      return [m, ...providers, ...providers.map((p) => (p as { provide?: unknown; useClass?: unknown }).useClass), ...imports.flatMap(walk)];
    };
    const all = walk(RewrapCliModule);
    for (const banned of [BullmqRunner, OutboxRelay, SystemSchedulers, SecretsRewrapConsumer, AppModule, DbModule, SecretsModule]) expect(all).not.toContain(banned);
    expect([...seen]).toEqual([RewrapCliModule, EnvModule]);
  });

  test('exit 2 on an unknown argument, with usage and nothing else', async () => {
    const { d } = await deps();
    const r = await runCli(['--wet-run'], d);
    expect(r.code).toBe(2);
    expect(r.out).toEqual([]);
  });

  test('exit 0 and counts; --dry-run writes nothing', async () => {
    const { d, store } = await deps();
    const dry = await runCli(['--dry-run'], d);
    expect(dry).toMatchObject({ code: 0, out: ['dry run: workspaces=1 rewrapped=1 alreadyTarget=0 failed=0'] });
    expect(store.calls.rewrap).toBe(0);
    const real = await runCli([], d);
    expect(real).toMatchObject({ code: 0, out: ['workspaces=1 rewrapped=1 alreadyTarget=0 failed=0'] });
    expect(store.calls.rewrap).toBe(1);
  });

  test('exit 1 when a DEK fails, naming id and version only', async () => {
    const { d } = await deps({ foreign: true });
    const r = await runCli([], d);
    expect(r.code).toBe(1);
    expect(r.err).toEqual([`failed: workspace ${WS} version 1`]);
  });

  test('exit 1 on a refusal, and no output holds key material or an error message', async () => {
    const { store } = await deps();
    const wrappedHex = (await store.get(tx, WS, 1))!.wrappedDek.toString('hex');
    const refused = await runCli([], { listWorkspaces: async () => [WS], db, store, target: kek(DEV_LOCAL_KEK_HEX) });
    expect(refused.code).toBe(1);
    expect(refused.err[0]).toMatch(/^refused: target KEK is the public dev key: refusing/);
    const boom = await runCli([], { listWorkspaces: async () => { throw Object.assign(new Error(`connect postgres://u:secret@h/${DEV_LOCAL_KEK_HEX}`), { code: 'ECONNREFUSED' }); }, db, store, target: kek() });
    expect(boom).toMatchObject({ code: 1, err: ['failed: Error ECONNREFUSED'] });
    const text = JSON.stringify([refused, boom]);
    for (const bad of [DEV_LOCAL_KEK_HEX, wrappedHex, 'secret']) expect(text).not.toContain(bad);
  });

  describe('workspace ids supplied by the caller (no owner credential)', () => {
    test('--workspaces ids are used and listWorkspaces is never called', async () => {
      const { d, store } = await deps();
      let listed = 0;
      const r = await runCli(['--workspaces', WS], { ...d, listWorkspaces: async () => { listed++; return []; } });
      expect(r).toMatchObject({ code: 0, out: ['workspaces=1 rewrapped=1 alreadyTarget=0 failed=0'] });
      expect(listed).toBe(0);
      expect(store.calls.rewrap).toBe(1);
    });

    test('works with no listWorkspaces dependency at all (the CLI then needs no owner database url)', async () => {
      const { d } = await deps();
      const { listWorkspaces: _unused, ...noList } = d;
      expect(await runCli(['--workspaces', WS, '--dry-run'], noList)).toMatchObject({ code: 0, out: ['dry run: workspaces=1 rewrapped=1 alreadyTarget=0 failed=0'] });
      expect(await runCli([], noList)).toMatchObject({ code: 1 }); // no ids and no lister: refuses, fail closed
    });

    test('--workspaces - reads ids from stdin, comma or newline separated', async () => {
      const { d } = await deps();
      const other = randomUUID();
      const r = await runCli(['--workspaces', '-'], { ...d, readStdin: async () => `${WS}\n${other},\n` });
      expect(r.out[0]).toMatch(/^workspaces=2 /);
    });

    test('anything that is not a uuid is rejected before any DEK is touched', async () => {
      const { d, store } = await deps();
      for (const bad of ['x', `${WS};drop`, `${WS},`, '', "' or 1=1 --", `${WS.toUpperCase()}x`, '--dry-run']) {
        const r = await runCli(['--workspaces', bad], d);
        expect(r.code).toBe(2);
        expect(r.out).toEqual([]);
      }
      expect(await runCli(['--workspaces'], d)).toMatchObject({ code: 2 });
      expect(store.calls.rewrap).toBe(0);
    });
  });
});
