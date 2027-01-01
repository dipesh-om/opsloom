// SP-CB-01 slice 6: the `sensitive.backfill` service. Fictional data only: ID numbers are built at run time (random digits plus the
// Verhoeff check digit) and no assertion message prints one.
import { Logger } from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { type QueueMessage, type TableMeta, verhoeffCheckDigit } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { LocalKekProvider } from '../../common/secrets/local-kek.provider';
import { DEV_LOCAL_KEK_HEX } from '../../common/secrets/local-key';
import { MemoryKeyStore } from '../../common/secrets/memory-key-store';
import { SecretBox } from '../../common/secrets/secret-box';
import { MemorySensitiveStore, SensitiveValueService } from '../../common/secrets/sensitive-value.service';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import type { PermissionService } from '../workspace/permission.service';
import type { RowWriter } from './row-writer';
import { type BackfillIo, type BackfillPayload, type BackfillRow, SENSITIVE_BACKFILL_ACTION, SENSITIVE_BACKFILL_KIND, SensitiveBackfillService } from './sensitive-backfill.service';

const tx = {} as Transaction<DB>;
const WS = randomUUID();
const OTHER_WS = randomUUID();
const TABLE = randomUUID();
const USER = randomUUID();
// a fixed fictional range: every number starts 99990000 (never issued), with random last digits and the Verhoeff check digit
const fakeId = (): string => {
  const base = '99990000' + Array.from({ length: 3 }, () => randomInt(0, 10)).join('');
  return base + verhoeffCheckDigit(base);
};
const badId = (id: string): string => id.slice(0, 11) + String((Number(id[11]) + 1) % 10);

const col = (key: string, type: string, extra: Record<string, unknown> = {}) => ({
  id: randomUUID(), tableId: TABLE, key, type, physicalName: `c_${key}`, deletedAt: null, isSystem: false, calc: null, options: {}, mask: null, ...extra,
});
function metaOf(ws = WS, over: Record<string, unknown> = {}): TableMeta {
  const cols = [col('plain_uid', 'text'), col('uid', 'sensitive', { options: { validator: 'aadhaar' } }), col('label', 'text'), ...(Object.values(over) as ReturnType<typeof col>[])];
  return { table: { id: TABLE, workspaceId: ws, archivedAt: null, dataRole: 'data' }, columnsByKey: new Map(cols.map((c) => [c.key, c])) } as unknown as TableMeta;
}

interface World {
  rows: BackfillRow[];
  audits: { action: string; data: Record<string, unknown> }[];
  jobs: QueueMessage[];
  writes: string[];
  io: BackfillIo;
  svc: SensitiveBackfillService;
  vault: SensitiveValueService;
  store: MemorySensitiveStore;
  writer: { write: jest.Mock };
  perms: { require: jest.Mock };
  /** What each call of the scrub function reports, in order (then zeros). */
  scrubs: { history: number; events: number; jobs: number; outbox: number; deadLetters: number }[];
  scrubCalls: string[];
}
function world(opts: { meta?: TableMeta; writeFails?: (rowId: string) => Error | null } = {}): World {
  const keys = new MemoryKeyStore();
  const box = new SecretBox(new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'test'), keys);
  const store = new MemorySensitiveStore();
  const vault = new SensitiveValueService(box, store);
  const meta = opts.meta ?? metaOf();
  const w = { rows: [] as BackfillRow[], audits: [] as World['audits'], jobs: [] as QueueMessage[], writes: [] as string[] } as World;
  w.store = store;
  w.vault = vault;
  // the row writer double seals through the real vault service exactly as RowWriter.sealSensitive does (token as the cell)
  w.writer = {
    write: jest.fn(async (t: Transaction<DB>, m: TableMeta, id: string, values: Record<string, unknown>) => {
      const fail = opts.writeFails?.(id);
      if (fail) throw fail;
      const row = w.rows.find((r) => r.id === id)!;
      row.target = await vault.write(t, m.table.workspaceId, String(values.uid));
      w.writes.push(id);
      return {};
    }),
  };
  w.scrubs = [];
  w.scrubCalls = [];
  w.perms = { require: jest.fn(async () => []) };
  w.io = {
    lockShared: async () => undefined,
    readBatch: async (_t, _m, _s, _g, afterId, limit) => w.rows.filter((r) => afterId === null || r.id > afterId).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit),
    attempt: async (_t, fn) => fn(),
    lockStart: async () => undefined,
    hasOpenRun: async () => {
      const finished = new Set(w.audits.filter((a) => a.data.phase === 'finish').map((a) => a.data.runId));
      return w.audits.some((a) => a.data.phase === 'start' && a.data.targetKey === 'uid' && !finished.has(a.data.runId));
    },
    scrub: async (_t, _ws, _tbl, key) => {
      w.scrubCalls.push(key);
      return w.scrubs.shift() ?? { history: 0, events: 0, jobs: 0, outbox: 0, deadLetters: 0 };
    },
    audit: async (_t, _ctx, entry) => void w.audits.push({ action: entry.action, data: entry.data as Record<string, unknown> }),
    readAudit: async () => w.audits.map((a) => a.data),
  };
  const catalog = {
    load: jest.fn(async (_t: unknown, _id: string, scope: { workspaceId?: string }) => {
      if (scope.workspaceId !== meta.table.workspaceId) throw new PlatformError('not_found', 'Not found');
      return meta;
    }),
  };
  const jobs = { enqueue: jest.fn(async (_t: unknown, m: QueueMessage) => void w.jobs.push(m)) };
  w.svc = new SensitiveBackfillService(
    catalog as never,
    w.perms as unknown as PermissionService,
    w.writer as unknown as RowWriter,
    jobs as never,
    { withTenant: (_c: unknown, fn: (t: Transaction<DB>) => unknown) => fn(tx) } as never,
    w.io,
  );
  w.svc.batchSize = 2;
  return w;
}
const seed = (w: World, n: number, mk: (i: number) => unknown): string[] => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    ids.push(id);
    w.rows.push({ id, archived: false, source: mk(i), target: null });
  }
  return ids;
};
const userCtx = (ws = WS, extra: Record<string, unknown> = {}): TenantContext => ({ workspaceId: ws, actor: { kind: 'user', userId: USER, roles: ['admin'], attributes: {}, ...extra }, requestId: 'r1' });
const payload = (p: Partial<BackfillPayload> = {}): BackfillPayload => ({
  runId: randomUUID(), tableId: TABLE, sourceKey: 'plain_uid', targetKey: 'uid', afterId: null, requestedBy: USER,
  counts: { scanned: 0, sealed: 0, skippedEmpty: 0, skippedInvalid: 0, alreadySet: 0, skippedArchived: 0, skippedLocked: 0, skippedFailed: 0 }, ...p,
});
/** What the queue does: run the message, then every message it sent, until none is left. */
async function drain(w: World, first: BackfillPayload, ws = WS, stopAfter = Infinity): Promise<void> {
  let next: BackfillPayload | null = first;
  let n = 0;
  while (next && n++ < stopAfter) {
    w.jobs.length = 0;
    await w.svc.handleBatch(tx, ws, next, 'job:1');
    next = w.jobs.length ? (w.jobs[0]!.payload as BackfillPayload) : null;
  }
}
const finishOf = (w: World) => w.audits.filter((a) => a.action === SENSITIVE_BACKFILL_ACTION && a.data.phase === 'finish');

describe('[security] [platform] sensitive.backfill (SP-CB-01 slice 6)', () => {
  beforeAll(() => Logger.overrideLogger(false));
  afterEach(() => jest.restoreAllMocks());
  test('round trip: every valid source value is sealed and the vault returns exactly it; counts only in the finish audit', async () => {
    const w = world();
    const values = [fakeId(), fakeId(), fakeId(), fakeId(), fakeId()];
    const ids = seed(w, 5, (i) => values[i]);
    await drain(w, payload());
    for (let i = 0; i < 5; i++) expect((await w.vault.unmask(tx, WS, w.rows.find((r) => r.id === ids[i])!.target as string)) === values[i]).toBe(true);
    expect(w.store.rows.size).toBe(5);
    const [fin] = finishOf(w);
    expect(fin!.data).toMatchObject({ outcome: 'finished', scanned: 5, sealed: 5, skipped_empty: 0, skipped_invalid: 0, already_set: 0 });
    // the source column is left alone (the operator drops it after verifying counts)
    expect(w.rows.every((r) => typeof r.source === 'string')).toBe(true);
  });

  test('an invalid value (bad checksum, wrong length) is skipped and counted, never sealed and never echoed', async () => {
    const w = world();
    const good = fakeId();
    const bad1 = badId(fakeId());
    const bad2 = '12345';
    seed(w, 3, (i) => [good, bad1, bad2][i]);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    await drain(w, payload());
    expect(finishOf(w)[0]!.data).toMatchObject({ scanned: 3, sealed: 1, skipped_invalid: 2 });
    expect(w.store.rows.size).toBe(1);
    const everything = JSON.stringify([w.audits, w.jobs, warn.mock.calls, log.mock.calls]);
    for (const v of [good, bad1, bad2]) expect(everything.includes(v)).toBe(false);
    jest.restoreAllMocks();
  });

  test('empty values (null, empty string, blanks) are skipped and counted', async () => {
    const w = world();
    seed(w, 4, (i) => [null, '', '   ', fakeId()][i]);
    await drain(w, payload());
    expect(finishOf(w)[0]!.data).toMatchObject({ scanned: 4, sealed: 1, skipped_empty: 3, skipped_invalid: 0 });
    expect(w.writer.write).toHaveBeenCalledTimes(1);
  });

  test('resume after an interruption reaches the same final state with no duplicate vault rows', async () => {
    const values = Array.from({ length: 5 }, fakeId);
    const full = world();
    seed(full, 5, (i) => values[i]);
    await drain(full, payload());

    const w = world();
    seed(w, 5, (i) => values[i]);
    await drain(w, payload(), WS, 1); // the first batch commits, then the worker dies: the next message never runs
    expect(w.store.rows.size).toBe(2);
    await drain(w, payload()); // the operator triggers again (or the queue redelivers from the start)
    expect(w.store.rows.size).toBe(5);
    expect(w.rows.map((r) => typeof r.target)).toEqual(full.rows.map((r) => typeof r.target));
    // the second pass found the first batch's rows already set and did not seal them again
    expect(finishOf(w)[0]!.data).toMatchObject({ scanned: 5, sealed: 3, already_set: 2 });
    expect(w.writer.write).toHaveBeenCalledTimes(5);
  });

  test('a rerun of a finished backfill seals nothing: everything is already_set', async () => {
    const w = world();
    seed(w, 3, fakeId);
    await drain(w, payload());
    const tokens = w.rows.map((r) => r.target);
    w.audits.length = 0;
    w.writer.write.mockClear();
    await drain(w, payload());
    expect(w.writer.write).not.toHaveBeenCalled();
    expect(w.rows.map((r) => r.target)).toEqual(tokens);
    expect(w.store.rows.size).toBe(3);
    expect(finishOf(w)[0]!.data).toMatchObject({ scanned: 3, sealed: 0, already_set: 3 });
  });

  test('archived and state-locked rows are counted apart, never silently lost', async () => {
    const locked = randomUUID();
    const w = world({ writeFails: (id) => (id === locked ? new PlatformError('state_locked', 'locked') : null) });
    const [a, b] = seed(w, 3, fakeId);
    w.rows[0]!.archived = true;
    w.rows[1]!.id = locked;
    void a; void b;
    await drain(w, payload());
    expect(finishOf(w)[0]!.data).toMatchObject({ scanned: 3, sealed: 1, skipped_archived: 1, skipped_locked: 1 });
  });

  describe('refusals', () => {
    const run = (sourceKey: string, targetKey: string, meta = metaOf()) => world({ meta }).svc.start(userCtx(), TABLE, { sourceKey, targetKey });
    test('target is not a sensitive column', async () => {
      await expect(run('plain_uid', 'label')).rejects.toMatchObject({ code: 'validation_failed', details: { reason: 'target_not_sensitive' } });
    });
    test('source is itself sensitive', async () => {
      const m = metaOf(WS, { uid2: col('uid2', 'sensitive') });
      await expect(run('uid2', 'uid', m)).rejects.toMatchObject({ details: { reason: 'source_sensitive' } });
    });
    test('converting in place (source equals target) is refused', async () => {
      await expect(run('uid', 'uid')).rejects.toMatchObject({ details: { reason: 'same_column' } });
      await expect(run('plain_uid', 'plain_uid')).rejects.toMatchObject({ details: { reason: 'same_column' } });
    });
    test('unknown, deleted and calculated columns are refused', async () => {
      await expect(run('nope', 'uid')).rejects.toMatchObject({ details: { reason: 'source_missing' } });
      await expect(run('plain_uid', 'nope')).rejects.toMatchObject({ details: { reason: 'target_missing' } });
      const m = metaOf(WS, { gone: col('gone', 'text', { deletedAt: 'x' }), calc: col('calc', 'text', { calc: {} }) });
      await expect(run('gone', 'uid', m)).rejects.toMatchObject({ details: { reason: 'source_missing' } });
      await expect(run('calc', 'uid', m)).rejects.toMatchObject({ details: { reason: 'source_unsupported' } });
    });
    test('a target whose validator is not aadhaar (none, or absent) is refused: full-number encryption is approved for Aadhaar only', async () => {
      const none = metaOf(WS, { uid: col('uid', 'sensitive', { options: { validator: 'none' } }) });
      await expect(run('plain_uid', 'uid', none)).rejects.toMatchObject({ details: { reason: 'target_validator' } });
      const absent = metaOf(WS, { uid: col('uid', 'sensitive', { options: {} }) });
      await expect(run('plain_uid', 'uid', absent)).rejects.toMatchObject({ details: { reason: 'target_validator' } });
    });
    test('a config-data table is refused', async () => {
      const m = metaOf();
      (m.table as { dataRole: string }).dataRole = 'config';
      await expect(run('plain_uid', 'uid', m)).rejects.toMatchObject({ details: { reason: 'config_table' } });
    });
    test('a source of a non-scalar kind is refused', async () => {
      const m = metaOf(WS, { f: col('f', 'file') });
      await expect(run('f', 'uid', m)).rejects.toMatchObject({ details: { reason: 'source_unsupported' } });
    });
    test('a refused start enqueues and audits nothing', async () => {
      const w = world();
      await expect(w.svc.start(userCtx(), TABLE, { sourceKey: 'plain_uid', targetKey: 'label' })).rejects.toBeInstanceOf(PlatformError);
      expect(w.jobs).toHaveLength(0);
      expect(w.audits).toHaveLength(0);
    });
    test('a run whose columns changed after the trigger ends as aborted with a code, writing nothing', async () => {
      const w = world({ meta: metaOf(WS, { uid: col('uid', 'text') }) });
      seed(w, 2, fakeId);
      await drain(w, payload());
      expect(w.writer.write).not.toHaveBeenCalled();
      expect(finishOf(w)[0]!.data).toMatchObject({ outcome: 'aborted', reason: 'target_not_sensitive' });
    });
  });

  describe('authorization', () => {
    test('start requires manage_tables, checked before anything else', async () => {
      const w = world();
      w.perms.require.mockRejectedValue(new PlatformError('missing_permission', 'no'));
      await expect(w.svc.start(userCtx(), TABLE, { sourceKey: 'plain_uid', targetKey: 'uid' })).rejects.toMatchObject({ code: 'missing_permission' });
      expect(w.perms.require).toHaveBeenCalledWith(expect.anything(), 'manage_tables');
      expect(w.jobs).toHaveLength(0);
      expect(w.audits).toHaveLength(0);
    });
    test('status requires manage_tables too', async () => {
      const w = world();
      w.perms.require.mockRejectedValue(new PlatformError('missing_permission', 'no'));
      await expect(w.svc.status(userCtx(), TABLE, randomUUID())).rejects.toMatchObject({ code: 'missing_permission' });
    });
    test.each([
      ['an API key', { kind: 'system', userId: null, apiKeyId: randomUUID() }],
      ['a system actor', { kind: 'system', userId: null }],
      ['a workflow actor', { kind: 'workflow', userId: null }],
      ['break-glass', { breakGlass: { grantId: 'g', expiresAt: 'x', includeHidden: false, includeHiddenState: 'none' } }],
    ])('%s is refused even before the permission check', async (_n, actor) => {
      const w = world();
      const ctx = userCtx(WS, actor);
      await expect(w.svc.start(ctx, TABLE, { sourceKey: 'plain_uid', targetKey: 'uid' })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(w.svc.status(ctx, TABLE, randomUUID())).rejects.toMatchObject({ code: 'forbidden' });
      expect(w.perms.require).not.toHaveBeenCalled();
      expect(w.jobs).toHaveLength(0);
    });
    test('a permitted start audits the start (counts only), then sends the first message', async () => {
      const w = world();
      const out = await w.svc.start(userCtx(), TABLE, { sourceKey: 'plain_uid', targetKey: 'uid' });
      expect(w.audits).toHaveLength(1);
      expect(w.audits[0]).toMatchObject({ action: SENSITIVE_BACKFILL_ACTION, data: { phase: 'start', runId: out.runId, sourceKey: 'plain_uid', targetKey: 'uid' } });
      expect(w.jobs).toHaveLength(1);
      expect(w.jobs[0]).toMatchObject({ kind: SENSITIVE_BACKFILL_KIND, workspaceId: WS });
      expect(w.jobs[0]!.idempotencyKey).toContain(out.runId);
    });
  });

  test('cross-workspace: a message for a table of another workspace finds no table, ends as aborted and writes nothing; a token does not open in another workspace', async () => {
    const w = world();
    seed(w, 2, fakeId);
    await w.svc.handleBatch(tx, OTHER_WS, payload(), 'job:1');
    expect(w.writer.write).not.toHaveBeenCalled();
    expect(w.jobs).toHaveLength(0);
    expect(finishOf(w)[0]!.data).toMatchObject({ outcome: 'aborted', reason: 'table_missing', sealed: 0 });
    expect(w.rows.every((r) => r.target === null)).toBe(true);
    await drain(w, payload());
    const token = w.rows[0]!.target as string;
    expect(await w.vault.unmask(tx, OTHER_WS, token)).toBeNull();
  });

  test('KEK outage fails closed: the batch throws, no cursor moves, no finish audit, nothing stored', async () => {
    const w = world({ writeFails: () => new PlatformError('not_ready', 'The secret store is not available') });
    seed(w, 3, fakeId);
    await expect(w.svc.handleBatch(tx, WS, payload(), 'job:1')).rejects.toMatchObject({ code: 'not_ready' });
    expect(w.jobs).toHaveLength(0);
    expect(finishOf(w)).toHaveLength(0);
    expect(w.store.rows.size).toBe(0);
    expect(w.rows.every((r) => r.target === null)).toBe(true);
  });

  test('a deterministic per-row refusal is counted as skipped_failed and the run goes on; the status is not clean', async () => {
    const poison = '00000000-0000-4000-8000-000000000002';
    const w = world({ writeFails: (id) => (id === poison ? new PlatformError('duplicate_key', 'x') : null) });
    seed(w, 4, fakeId);
    await drain(w, payload());
    expect(finishOf(w)[0]!.data).toMatchObject({ outcome: 'finished', scanned: 4, sealed: 3, skipped_failed: 1 });
    expect(w.store.rows.size).toBe(3);
    const run = payload();
    w.audits.push({ action: SENSITIVE_BACKFILL_ACTION, data: { phase: 'finish', runId: run.runId, outcome: 'finished', ...finishOf(w)[0]!.data, } });
    expect(await w.svc.status(userCtx(), TABLE, run.runId)).toMatchObject({ state: 'finished', clean: false });
  });

  test('a Postgres integrity error (class 23) on one row is counted as skipped_failed; any other non-platform error still throws', async () => {
    const pgErr = Object.assign(new Error('violates a constraint'), { code: '23514', severity: 'ERROR' });
    const poison = '00000000-0000-4000-8000-000000000002';
    const w = world({ writeFails: (id) => (id === poison ? pgErr : null) });
    seed(w, 3, fakeId);
    await drain(w, payload());
    expect(finishOf(w)[0]!.data).toMatchObject({ outcome: 'finished', scanned: 3, sealed: 2, skipped_failed: 1 });
    const other = world({ writeFails: () => Object.assign(new Error('connection lost'), { code: '08006', severity: 'FATAL' }) });
    seed(other, 2, fakeId);
    await expect(other.svc.handleBatch(tx, WS, payload(), 'job:1')).rejects.toMatchObject({ code: 'internal' });
  });

  describe('run guard', () => {
    const body = { sourceKey: 'plain_uid', targetKey: 'uid' };
    test('a second start while a run on the same table and target has no finish entry is refused 409 run_in_progress, queueing and auditing nothing', async () => {
      const w = world();
      await w.svc.start(userCtx(), TABLE, body);
      await expect(w.svc.start(userCtx(), TABLE, body)).rejects.toMatchObject({ code: 'conflict', details: { reason: 'run_in_progress' } });
      expect(w.jobs).toHaveLength(1);
      expect(w.audits).toHaveLength(1);
    });
    test('once the run has finished a new start is allowed', async () => {
      const w = world();
      const { runId } = await w.svc.start(userCtx(), TABLE, body);
      await drain(w, payload({ runId }));
      await expect(w.svc.start(userCtx(), TABLE, body)).resolves.toHaveProperty('runId');
    });
  });

  describe('scrub (the last step before the plain column is dropped)', () => {
    const finished = (w: World, runId: string, counts: Record<string, number> = {}) => {
      w.audits.push({ action: SENSITIVE_BACKFILL_ACTION, data: { phase: 'start', runId, sourceKey: 'plain_uid', targetKey: 'uid' } });
      w.audits.push({ action: SENSITIVE_BACKFILL_ACTION, data: { phase: 'finish', runId, outcome: 'finished', scanned: 3, sealed: 3, ...counts } });
    };
    test('rewrites the source column until nothing is left and audits counts only', async () => {
      const w = world();
      const runId = randomUUID();
      finished(w, runId);
      w.scrubs.push({ history: 5, events: 2, jobs: 1, outbox: 4, deadLetters: 1 }, { history: 3, events: 0, jobs: 0, outbox: 0, deadLetters: 0 });
      const out = await w.svc.scrub(userCtx(), TABLE, runId);
      expect(out).toEqual({ runId, scrubbed: { history: 8, events: 2, jobs: 1, outbox: 4, deadLetters: 1 }, done: true });
      expect(w.scrubCalls).toEqual(['plain_uid', 'plain_uid', 'plain_uid']);
      const last = w.audits[w.audits.length - 1]!;
      expect(last.data).toEqual({ phase: 'scrub', runId, sourceKey: 'plain_uid', history: 8, events: 2, jobs: 1, outbox: 4, dead_letters: 1, done: true });
    });
    test('repeating it finds nothing and changes nothing (idempotent)', async () => {
      const w = world();
      const runId = randomUUID();
      finished(w, runId);
      expect(await w.svc.scrub(userCtx(), TABLE, runId)).toMatchObject({ scrubbed: { history: 0, events: 0, jobs: 0, outbox: 0, deadLetters: 0 }, done: true });
    });
    test.each([
      ['a run that is still running', (w: World, id: string) => w.audits.push({ action: SENSITIVE_BACKFILL_ACTION, data: { phase: 'start', runId: id, sourceKey: 'plain_uid', targetKey: 'uid' } })],
      ['a run that skipped rows as invalid', (w: World, id: string) => finished(w, id, { skipped_invalid: 1 })],
      ['a run that skipped rows as failed', (w: World, id: string) => finished(w, id, { skipped_failed: 1 })],
      ['a run that was aborted', (w: World, id: string) => { finished(w, id); (w.audits[w.audits.length - 1]!.data as Record<string, unknown>).outcome = 'aborted'; void id; }],
    ])('%s is refused (run_not_clean) and scrubs nothing', async (_n, setup) => {
      const w = world();
      const runId = randomUUID();
      setup(w, runId);
      await expect(w.svc.scrub(userCtx(), TABLE, runId)).rejects.toMatchObject({ code: 'conflict', details: { reason: 'run_not_clean' } });
      expect(w.scrubCalls).toHaveLength(0);
    });
    test('an unknown run is not found; a key, a system actor or a member without manage_tables is refused', async () => {
      const w = world();
      await expect(w.svc.scrub(userCtx(), TABLE, randomUUID())).rejects.toMatchObject({ code: 'not_found' });
      await expect(w.svc.scrub(userCtx(WS, { kind: 'system', userId: null, apiKeyId: randomUUID() }), TABLE, randomUUID())).rejects.toMatchObject({ code: 'forbidden' });
      w.perms.require.mockRejectedValue(new PlatformError('missing_permission', 'no'));
      await expect(w.svc.scrub(userCtx(), TABLE, randomUUID())).rejects.toMatchObject({ code: 'missing_permission' });
      expect(w.scrubCalls).toHaveLength(0);
    });
    test('a request that stops at its call limit with work left reports done: false', async () => {
      const w = world();
      const runId = randomUUID();
      finished(w, runId);
      for (let i = 0; i < 60; i++) w.scrubs.push({ history: 1, events: 0, jobs: 0, outbox: 0, deadLetters: 0 });
      const out = await w.svc.scrub(userCtx(), TABLE, runId);
      expect(out.done).toBe(false);
      expect(out.scrubbed.history).toBe(50);
    });
  });

  test('status is clean only for a finished run with nothing skipped as invalid, archived, locked or failed (empty and already_set do not count)', async () => {
    const w = world();
    seed(w, 3, (i) => [fakeId(), null, fakeId()][i]);
    const { runId } = await w.svc.start(userCtx(), TABLE, { sourceKey: 'plain_uid', targetKey: 'uid' });
    expect(await w.svc.status(userCtx(), TABLE, runId)).toMatchObject({ state: 'running', clean: false });
    await drain(w, payload({ runId }));
    expect(await w.svc.status(userCtx(), TABLE, runId)).toMatchObject({ state: 'finished', clean: true, counts: { skippedEmpty: 1 } });
  });

  test('any other write failure surfaces as a code only, never the error text', async () => {
    const w = world({ writeFails: () => new Error('duplicate key value violates unique constraint (uid)=(some cell value)') });
    seed(w, 1, fakeId);
    const err = await w.svc.handleBatch(tx, WS, payload(), 'job:1').catch((e: Error) => e);
    expect(err).toBeInstanceOf(PlatformError);
    expect(String((err as Error).message)).not.toContain('cell value');
  });

  test('onDead writes a failed finish with the counts so far and a code', async () => {
    const w = world();
    const p = payload({ counts: { scanned: 4, sealed: 3, skippedEmpty: 1, skippedInvalid: 0, alreadySet: 0, skippedArchived: 0, skippedLocked: 0, skippedFailed: 0 } });
    await w.svc.handleDead(tx, WS, p, 'job:1', 'retries exhausted: value zz-secret-marker');
    expect(finishOf(w)[0]!.data).toMatchObject({ outcome: 'failed', scanned: 4, sealed: 3, skipped_empty: 1 });
    expect(JSON.stringify(w.audits)).not.toContain('zz-secret-marker');
  });

  test('status reports running until a finish entry exists, then the counts', async () => {
    const w = world();
    const { runId } = await w.svc.start(userCtx(), TABLE, { sourceKey: 'plain_uid', targetKey: 'uid' });
    expect(await w.svc.status(userCtx(), TABLE, runId)).toMatchObject({ state: 'running' });
    seed(w, 2, fakeId);
    await drain(w, payload({ runId }));
    expect(await w.svc.status(userCtx(), TABLE, runId)).toMatchObject({ state: 'finished', counts: { scanned: 2, sealed: 2 } });
  });

  test('leak guard: no value, token or 12-digit run appears in any log line, audit entry or queued payload across a mixed run', async () => {
    const w = world();
    const good = [fakeId(), fakeId(), fakeId()];
    const bad = badId(fakeId());
    seed(w, 5, (i) => [good[0], bad, '', good[1], good[2]][i]);
    const lines: unknown[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void lines.push(a)));
    await w.svc.start(userCtx(), TABLE, { sourceKey: 'plain_uid', targetKey: 'uid' });
    const queued: unknown[] = [...w.jobs];
    await drain(w, payload());
    const tokens = w.rows.map((r) => r.target).filter(Boolean) as string[];
    const everything = JSON.stringify([lines, w.audits, queued, w.jobs]);
    for (const v of [...good, bad, ...tokens]) expect(everything.includes(v)).toBe(false);
    expect(/(?<![0-9a-f-])\d{12}(?![0-9a-f-])/.test(everything)).toBe(false);
    spies.forEach((s) => s.mockRestore());
  });
});
