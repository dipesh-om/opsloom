import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { activateWorkspace, countOverdue, loadManifest, describeOverdue, refreshViews, verifyCommitted, type ActivateDeps, type OverdueCounts } from './activate';
import { MoveError } from './errors';
import type { Query } from './export';
import type { Manifest } from './manifest';

// the directory check of the manifest module is covered by its own specs: here the manifest it reads is a small file
jest.mock('./manifest', () => ({ ...jest.requireActual('./manifest'), verifyExport: jest.fn(async () => []) }));

const WS = '0192f6a0-0000-7000-8000-000000000001';
const OTHER = '0192f6a0-0000-7000-8000-000000000002';
type Rows = Record<string, unknown>[];
type Answer = Rows | ((params: unknown[]) => Rows);

/** A database that answers by the first matching pattern and remembers every statement; `fetch` serves a cursor's rows once. */
function fake(answers: [RegExp, Answer][]): Query & { log: string[] } {
  const log: string[] = [];
  const cursors: Rows[] = [];
  return {
    log,
    async query(text: string, params: unknown[] = []) {
      log.push(text);
      if (/^declare wb_export/.test(text)) {
        const hit = answers.find(([re]) => re.test(text.replace(/^declare wb_export no scroll cursor for /, '')));
        const a = hit ? hit[1] : [];
        cursors.push(typeof a === 'function' ? a(params) : [...a]);
        return { rows: [] };
      }
      if (/^fetch/.test(text)) return { rows: cursors[cursors.length - 1]!.splice(0) };
      const hit = answers.find(([re]) => re.test(text));
      const a = hit ? hit[1] : [];
      return { rows: typeof a === 'function' ? a(params) : a };
    },
  } as unknown as Query & { log: string[] };
}

const OWNER: [RegExp, Answer] = [/session_user/, [{ s: 'wb_owner' }]];
const status = (s: string): [RegExp, Answer] => [/from public\.workspaces where id/, [{ key: 'acme', status: s }]];
const writes = (db: { log: string[] }): string[] => db.log.filter((l) => /^(insert|update|select private\.queue_send)/i.test(l.trim()));

describe('[tenancy] refresh-views gates', () => {
  const reports: [RegExp, Answer] = [/from public\.reports where workspace_id = \$1 and deleted_at is null/, [{ id: 'r1', key: 'sales' }]];
  it('refuses a login that is not the owner, and a workspace that is not suspended, before any write', async () => {
    const notOwner = fake([[/session_user/, [{ s: 'wb_app' }]], status('suspended'), reports]);
    await expect(refreshViews(notOwner, WS)).rejects.toMatchObject({ code: 'login_lacks_right' });
    expect(writes(notOwner)).toEqual([]);
    const active = fake([OWNER, status('active'), reports]);
    await expect(refreshViews(active, WS)).rejects.toMatchObject({ code: 'not_suspended' });
    expect(active.log.some((l) => /begin/.test(l))).toBe(false);
  });
  it('queues one build for a report without a view, none for one that has a view, and nothing in a dry run', async () => {
    const answers = (built: boolean): [RegExp, Answer][] => [OWNER, status('suspended'), reports, [/from pg_catalog\.pg_class/, [{ b: built }]], [/insert into public\.report_refreshes/, [{ id: 'f1' }]], [/group by status/, [{ status: 'queued', n: '1' }]]];
    const fresh = fake(answers(false));
    expect(await refreshViews(fresh, WS)).toEqual({ reports: 1, alreadyBuilt: 0, queued: 1, builds: { queued: 1 } });
    expect(fresh.log.filter((l) => /queue_send/.test(l))).toHaveLength(1);
    const built = fake(answers(true));
    expect(await refreshViews(built, WS)).toMatchObject({ alreadyBuilt: 1, queued: 0 });
    expect(writes(built)).toEqual([]);
    const dry = fake(answers(false));
    expect(await refreshViews(dry, WS, { dryRun: true })).toMatchObject({ queued: 1 });
    expect(writes(dry)).toEqual([]);
  });
  it('sets the schedule of a report again when it skips its queued scheduled refresh', async () => {
    const db = fake([
      OWNER, status('suspended'), reports, [/from pg_catalog\.pg_class/, [{ b: false }]],
      [/from public\.report_refreshes where workspace_id = \$1 and report_id/, [{ id: 'old', trigger: 'schedule', status: 'queued' }]],
      [/select schedule_cron, status from public\.reports/, [{ schedule_cron: '0 9 * * *', status: 'ready' }]],
      [/insert into public\.report_refreshes/, [{ id: 'f1' }]],
    ]);
    await refreshViews(db, WS);
    expect(db.log.some((l) => /update public\.reports set next_refresh_at/.test(l))).toBe(true);
  });
});

describe('[tenancy] activate counts what fires at once', () => {
  it('counts each due category and the queued messages by queue and kind, wb_platform included, and leaves out the refresh-views builds', async () => {
    const one = (n: string): Rows => [{ n }];
    const db = fake([
      [/from public\.run_timers/, one('2')], [/from public\.inflow_syncs/, one('3')], [/from public\.reports r/, one('1')], [/from public\.invokers/, one('4')],
      [/from public\.queue_outbox/, [{ queue: 'wb_jobs', kind: 'timer', n: '5' }, { queue: 'wb_platform', kind: 'channel.deliver', n: '1' }]],
    ]);
    const o = await countOverdue(db, WS);
    expect(o).toEqual({ timers: 2, syncs: 3, reports: 1, invokers: 4, queued: { 'wb_jobs/timer': 5, 'wb_platform/channel.deliver': 1 }, total: 16 });
    expect(db.log.find((l) => /queue_outbox/.test(l))).toContain("<> 'build_report'");
  });
});

describe('[tenancy] activate gates', () => {
  const overdue: OverdueCounts = { timers: 1, syncs: 0, reports: 0, invokers: 0, queued: {}, total: 1 };
  const manifest = { workspaceId: WS, tables: {}, data: { schema: 'data_acme', tables: [] } } as unknown as Manifest;
  const opts = { workspaceId: WS, dir: '/x', manifestSha256: 'a'.repeat(64), acceptOverdue: 1 };
  const base = (over: Partial<ActivateDeps> = {}): ActivateDeps & { resumed: number; checked: number } => {
    const d = {
      resumed: 0,
      checked: 0,
      checkKeys: async () => {
        d.checked++;
        return { tried: 2, failed: [] };
      },
      resume: async () => {
        d.resumed++;
        return 'active';
      },
      loadManifest: async () => manifest,
      verify: async () => ({ tables: 3, rows: 9 }),
      ...over,
    };
    return d;
  };
  const dbOf = (st = 'suspended'): ReturnType<typeof fake> =>
    fake([OWNER, status(st), [/from public\.run_timers/, [{ n: String(overdue.timers) }]], [/from public\.(inflow_syncs|reports r|invokers)/, [{ n: '0' }]], [/from public\.queue_outbox/, []], [/from public\.reports where workspace_id = \$1 and deleted_at/, []], [/group by status/, []]]);

  it('resumes when every gate passes', async () => {
    const deps = base();
    expect((await activateWorkspace(dbOf(), opts, deps)).status).toBe('active');
    expect(deps.resumed).toBe(1);
  });
  it.each([
    ['not suspended (a second activate)', 'active', {}, 'not_suspended'],
    ['a directory of another workspace', 'suspended', { loadManifest: async () => { throw new MoveError('workspace_differs', 'x'); } }, 'workspace_differs'],
    ['a hash that differs', 'suspended', { loadManifest: async () => { throw new MoveError('manifest_hash_differs', 'x'); } }, 'manifest_hash_differs'],
    ['committed data that differs', 'suspended', { verify: async () => { throw new MoveError('verify_failed', 'x'); } }, 'verify_failed'],
    ['a key that does not unwrap', 'suspended', { checkKeys: async () => ({ tried: 2, failed: [2] }) }, 'keys_not_unwrapped'],
    ['no key at all', 'suspended', { checkKeys: async () => ({ tried: 0, failed: [] }) }, 'keys_not_unwrapped'],
  ] as const)('refuses %s and never resumes', async (_n, st, over, code) => {
    const deps = base(over as Partial<ActivateDeps>);
    const db = dbOf(st);
    await expect(activateWorkspace(db, opts, deps)).rejects.toMatchObject({ code });
    expect(deps.resumed).toBe(0);
    if (code === 'not_suspended') {
      // activate's own check: it refuses before the verify, the key check and the overdue count, not only in refreshViews
      expect(db.log.some((l) => /run_timers|queue_outbox|report_refreshes/.test(l))).toBe(false);
      expect(deps.checked).toBe(0);
    }
    expect(writes(db)).toEqual([]);
  });
  it('refuses a wrong --accept-overdue and prints the real number, with nothing queued', async () => {
    const deps = base();
    const db = dbOf();
    const e = (await activateWorkspace(db, { ...opts, acceptOverdue: 0 }, deps).catch((x: unknown) => x)) as MoveError;
    expect(e.code).toBe('overdue_differs');
    expect(e.message).toContain('--accept-overdue 1');
    expect(deps.resumed).toBe(0);
    expect(writes(db)).toEqual([]);
  });
  it('queues and resumes nothing in a dry run', async () => {
    const deps = base();
    const db = dbOf();
    expect((await activateWorkspace(db, { ...opts, dryRun: true }, deps)).status).toBe('suspended');
    expect(deps.resumed).toBe(0);
    expect(writes(db)).toEqual([]);
  });
  it('says what the database holds after a resume that failed: still suspended, or active when the answer was lost', async () => {
    const lost = async (): Promise<string> => {
      throw new Error('timeout');
    };
    const still = (await activateWorkspace(dbOf(), opts, base({ resume: lost })).catch((x: unknown) => x)) as MoveError;
    expect(still.code).toBe('resume_failed');
    expect(still.message).toContain('still suspended');
    // the status the database answers changes between the first read and the one after the failure
    let reads = 0;
    const db = fake([OWNER, [/from public\.workspaces where id/, () => [{ key: 'acme', status: ++reads <= 2 ? 'suspended' : 'active' }]], [/from public\.run_timers/, [{ n: '1' }]], [/from public\.(inflow_syncs|reports r|invokers)/, [{ n: '0' }]], [/from public\.queue_outbox/, []], [/from public\.reports where workspace_id = \$1 and deleted_at/, []], [/group by status/, []]]);
    const active = (await activateWorkspace(db, opts, base({ resume: lost })).catch((x: unknown) => x)) as MoveError;
    expect(active.message).toContain("NOW 'active'");
    expect(active.message).not.toContain('still suspended');
  });
  it('refuses a workspace id that is not a uuid and a negative --accept-overdue before reading anything', async () => {
    const db = dbOf();
    await expect(activateWorkspace(db, { ...opts, workspaceId: 'nope' }, base())).rejects.toMatchObject({ code: 'bad_arguments' });
    await expect(activateWorkspace(db, { ...opts, acceptOverdue: -1 }, base())).rejects.toMatchObject({ code: 'bad_arguments' });
    expect(db.log).toEqual([]);
  });
});

describe('[tenancy] activate reads the export directory it is given', () => {
  const write = (m: Record<string, unknown>): { dir: string; sha: string } => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-manifest-'));
    const bytes = Buffer.from(JSON.stringify(m));
    writeFileSync(path.join(dir, 'manifest.json'), bytes);
    return { dir, sha: createHash('sha256').update(bytes).digest('hex') };
  };
  it('returns the manifest of this workspace, whatever the case of the id', async () => {
    const { dir, sha } = write({ workspaceId: WS.toUpperCase() });
    expect((await loadManifest(dir, sha, WS)).workspaceId).toBe(WS.toUpperCase());
  });
  it('refuses the export of another workspace even when its hash is the one given', async () => {
    const { dir, sha } = write({ workspaceId: OTHER });
    await expect(loadManifest(dir, sha, WS)).rejects.toMatchObject({ code: 'workspace_differs' });
  });
  it('refuses a hash that is not the one of the file, and a hash that is not a sha256', async () => {
    const { dir } = write({ workspaceId: WS });
    await expect(loadManifest(dir, 'f'.repeat(64), WS)).rejects.toMatchObject({ code: 'manifest_hash_differs' });
    await expect(loadManifest(dir, 'abc', WS)).rejects.toMatchObject({ code: 'bad_arguments' });
  });
});

describe('[tenancy] the overdue line says what a suspension does not hold', () => {
  it('names the wb_platform messages when there are any, and only then', () => {
    const o: OverdueCounts = { timers: 0, syncs: 0, reports: 0, invokers: 0, queued: { 'wb_platform/channel.deliver': 2 }, total: 2 };
    expect(describeOverdue(o)).toContain('does not hold them');
    expect(describeOverdue({ ...o, queued: { 'wb_jobs/timer': 2 } })).not.toContain('wb_platform');
  });
});

describe('[tenancy] activate verifies the committed data by the imported ids', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-verify-'));
  writeFileSync(path.join(dir, 'ws.ndjson'), `${JSON.stringify({ id: WS, name: 'a' })}\n`);
  const manifest = { workspaceId: WS, tables: { 'public.workspaces': { file: 'ws.ndjson', rows: 1, sha256: 'x' } }, data: { schema: 'data_acme', tables: [] } } as unknown as Manifest;
  const answers = (target: Rows): [RegExp, Answer][] => [
    [/pg_index/, [{ c: 'id' }]],
    [/to_jsonb\(t\)/, () => target.map((r) => ({ t: JSON.stringify(r) }))],
    [/from public\.workspaces where id/, [{ key: 'acme', status: 'suspended' }]],
  ];
  it('passes when every imported id is on the target, and ignores a row that is not an imported id', async () => {
    const db = fake(answers([{ id: WS, name: 'a' }, { id: OTHER, name: 'cron-made' }]));
    expect(await verifyCommitted(db, WS, dir, manifest)).toEqual({ tables: 1, rows: 1 });
  });
  it('reads the data table names as the owner, before it switches to the data role (wb_ddl has no grant on public.data_tables)', async () => {
    const m = { ...manifest, data: { schema: 'data_acme', tables: [{ id: 't1', file: 'd.ndjson', rows: 0, sha256: 'x' }] } } as unknown as Manifest;
    const db = fake([...answers([{ id: WS, name: 'a' }]), [/from public\.data_tables/, [{ schema_version: 1 }]]]);
    await verifyCommitted(db, WS, dir, m).catch(() => undefined);
    const role = db.log.findIndex((l) => /set local role wb_ddl/.test(l));
    const names = db.log.findIndex((l) => /public\.data_tables/.test(l));
    expect(role).toBeGreaterThan(-1);
    expect(names).toBeGreaterThan(-1);
    expect(names).toBeLessThan(role);
  });
  it('fails, naming the table and the counts, when an imported id is missing', async () => {
    const db = fake(answers([{ id: OTHER, name: 'other' }]));
    const e = (await verifyCommitted(db, WS, dir, manifest).catch((x: unknown) => x)) as MoveError;
    expect(e.code).toBe('verify_failed');
    expect(e.message).toContain('public.workspaces: 0 of 1 imported ids found');
    expect(e.message).not.toContain('cron-made');
  });
});
