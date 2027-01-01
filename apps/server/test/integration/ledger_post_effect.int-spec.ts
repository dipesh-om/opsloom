// CE-L1 slice 5b: the `ledger_post` commit effect at run time. It posts inside the move's own transaction with the key
// `wf:{run_id}:{move_id}:{part}` (move_id = the run's lock_version when the move started), so a rejected post rolls the whole
// move back, a retried move posts once and every new move posts again. A dry run shows the lines and writes nothing.
import type { CommitEffect, RunDTO, TransitionResult } from '@wb/types';
import { randomUUID } from 'node:crypto';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerWorkflowPost } from '../../src/modules/ledger/ledger-workflow-post';
import { SEED } from '../support/tokens';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const post = (over: Record<string, unknown> = {}, key = 'pay', extra: Partial<CommitEffect> = {}): CommitEffect =>
  ({
    key,
    kind: 'ledger_post',
    table: '',
    ledger: { lines: [{ account: '@pool', bucket: 'available', amount: '-500' }, { account: 'shop', bucket: 'available', amount: '500' }], ...over },
    ...extra,
  }) as CommitEffect;

describe('[integrations] ledger_post effect: run time', () => {
  const hooks: PipelineHooks = {};
  let t: TestApp;
  let ws: string;
  let other: string;
  let n = 0;

  const entries = () =>
    adminSql<{ id: string; idempotency_key: string; run_id: string | null; source: Record<string, any>; reason: string | null; approved_by: string | null }>(
      `select id, idempotency_key, run_id, source, reason, approved_by from ledger_entries where workspace_id = $1 order by seq`,
      [ws],
    );
  const balance = async (account: string): Promise<string> =>
    (await adminSql<{ b: string }>(`select coalesce(sum(l.amount_minor), 0)::text b from ledger_lines l join ledger_accounts a on a.id = l.account_id where l.workspace_id = $1 and a.workspace_id = $1 and a.key = $2`, [ws, account]))[0].b;
  const lockVersion = async (run: string): Promise<number> => Number((await adminSql<{ v: string }>(`select lock_version v from workflow_runs where id = $1`, [run]))[0].v);
  const stateOf = async (run: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [run]))[0].key;
  const codes = (r: { body: { details?: { problems?: { code: string }[]; reason?: string } } }): string[] => (r.body.details?.problems ?? []).map((x) => x.code);

  /** A standalone workflow: start -go-> mid -again-> mid -finish-> done; `go` and `again` carry `effects`. */
  const flow = async (effects: CommitEffect[]): Promise<{ run: string; workflowId: string }> => {
    const key = `lpe_${++n}`;
    const { workflowId } = await makeWorkflow(ws, 'alice', {
      key,
      states: [st('start', 'initial'), st('mid', 'normal'), st('done', 'final')],
      transitions: [
        { key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'mid', commitEffects: effects },
        { key: 'again', name: 'Again', fromStateKey: 'mid', toStateKey: 'mid', commitEffects: effects },
        { key: 'finish', name: 'Finish', fromStateKey: 'mid', toStateKey: 'done' },
      ],
    });
    const run = (await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {} })).body as RunDTO;
    return { run: run.id, workflowId };
  };
  const fire = (run: string, key: string, body: Record<string, unknown> = {}) => as('alice').post(`/v1/runs/${run}/transitions/${key}`).send({ input: {}, ...body });

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', {})).id;
    other = (await makeWorkspace('zed', {})).id;
    for (const w of [ws, other]) {
      await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available'),($1,'held','Held')`, [w]);
      await adminSql(`insert into ledger_buckets (workspace_id, key, label, allow_negative) values ($1,'down_payment','Down payment',false)`, [w]);
      await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@pool','Pool',true),($1,'@clearing','Clearing',true),($1,'shop','Shop',false),($1,'cust','Cust',false),($1,'dpc','Down payer',false)`, [w]);
    }
  });
  afterEach(() => {
    hooks.afterPreCommit = undefined;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('one post per move: the key, source, run and workflow actor are the engine\'s, balances move', async () => {
    const { run, workflowId } = await flow([post({ reason: 'payout' })]);
    const move = await lockVersion(run);
    const r = await fire(run, 'go');
    expect([r.status, (r.body as TransitionResult).committed]).toEqual([200, true]);
    const [e, ...rest] = (await entries()).filter((x) => x.run_id === run);
    expect(rest).toHaveLength(0);
    expect(e.idempotency_key).toBe(`wf:${run}:${move}:pay`);
    expect(e.reason).toBe('payout');
    expect(await adminSql(`select 1 from ledger_entries where id = $1 and kind = 'posting' and transfer_group is null`, [e.id])).toHaveLength(1);
    expect(e.approved_by).toBeNull();
    expect(e.source).toMatchObject({ kind: 'workflow', workflowId, transitionKey: 'go', effectKey: 'pay' });
    expect(await balance('shop')).toBe('500');
    expect((r.body as TransitionResult).steps.find((s) => s.key === 'effect:pay')?.status).toBe('passed');
  });

  describe('entry kinds (PAY-GAP-5)', () => {
    const dpLines = (account = 'dpc', amount = '500') => [
      { account: '@clearing', bucket: 'down_payment', amount: `-${amount}` },
      { account, bucket: 'down_payment', amount },
    ];
    const detail = async (id: string) =>
      (await adminSql<{ kind: string; transfer_group: string | null; idempotency_key: string; request_hash: string }>(`select kind, transfer_group, idempotency_key, request_hash from ledger_entries where id = $1`, [id]))[0];

    test('kind transfer posts a transfer entry with a transfer group, under the wf: key', async () => {
      const { run } = await flow([post({ kind: 'transfer', lines: [{ account: 'shop', bucket: 'available', amount: '-100' }, { account: 'shop', bucket: 'held', amount: '100' }] })]);
      const move = await lockVersion(run);
      expect((await fire(run, 'go')).status).toBe(200);
      const [e, ...rest] = (await entries()).filter((x) => x.run_id === run);
      expect(rest).toHaveLength(0);
      expect(e.idempotency_key).toBe(`wf:${run}:${move}:pay`);
      const d = await detail(e.id);
      expect(d.kind).toBe('transfer');
      expect(d.transfer_group).not.toBeNull();
    });

    test('kind down_payment lands in the down_payment bucket under the dp:wf: key', async () => {
      const { run } = await flow([post({ kind: 'down_payment', lines: dpLines('dpc', '500') }, 'dp')]);
      const move = await lockVersion(run);
      const r = await fire(run, 'go');
      expect(r.status).toBe(200);
      const [e] = (await entries()).filter((x) => x.run_id === run);
      expect(e.idempotency_key).toBe(`dp:wf:${run}:${move}:dp`);
      expect(e.source).toMatchObject({ kind: 'workflow', effectKey: 'dp' });
      expect((await detail(e.id)).kind).toBe('down_payment');
      const [b] = await adminSql<{ b: string }>(
        `select coalesce(sum(l.amount_minor), 0)::text b from ledger_lines l join ledger_accounts a on a.id = l.account_id join ledger_buckets k on k.id = l.bucket_id where l.entry_id = $1 and a.key = 'dpc' and k.key = 'down_payment'`,
        [e.id],
      );
      expect(b.b).toBe('500');
    });

    test('a down payment retried after a RowChanged keeps one dp: key and one entry', async () => {
      const { run } = await flow([post({ kind: 'down_payment', lines: dpLines() }, 'dp')]);
      let bumped = false;
      hooks.afterPreCommit = async () => {
        if (bumped) return;
        bumped = true;
        await adminSql(`update workflow_runs set lock_version = lock_version + 1 where id = $1`, [run]);
      };
      const start = await lockVersion(run);
      expect((await fire(run, 'go')).status).toBe(200);
      expect((await entries()).filter((x) => x.run_id === run).map((x) => x.idempotency_key)).toEqual([`dp:wf:${run}:${start + 1}:dp`]);
    });

    test('a down payment whose computed sign is wrong is refused by the poster and rolls the move back', async () => {
      // {expr} amounts are only known at run time, so the publish check passes and the poster refuses
      const wrongSign = [{ account: '@clearing', bucket: 'down_payment', amount: { expr: { '*': [500, 1] } } }, { account: 'dpc', bucket: 'down_payment', amount: { expr: { '*': [500, -1] } } }];
      const { run } = await flow([post({ kind: 'down_payment', lines: wrongSign }, 'dp')]);
      const before = (await entries()).length;
      const r = await fire(run, 'go');
      expect([r.status >= 400, JSON.stringify(r.body).includes('ledger_down_payment_shape')]).toEqual([true, true]);
      expect(await stateOf(run)).toBe('start');
      expect((await entries()).length).toBe(before);
    });

    test('a transfer that is unbalanced at run time is refused and rolls the move back', async () => {
      const off = [{ account: 'shop', bucket: 'available', amount: { expr: { '*': [100, -1] } } }, { account: 'shop', bucket: 'held', amount: { expr: { '*': [90, 1] } } }];
      const { run } = await flow([post({ kind: 'transfer', lines: off })]);
      const r = await fire(run, 'go');
      expect([r.status >= 400, JSON.stringify(r.body).includes('ledger_unbalanced')]).toEqual([true, true]);
      expect(await stateOf(run)).toBe('start');
    });

    test('the same key with a changed kind conflicts instead of replaying', async () => {
      const svc = t.app.get(LedgerWorkflowPost);
      const db = t.app.get(DbService);
      const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: `kind-conflict-${randomUUID()}` };
      const runId = randomUUID();
      const base = { runId, moveId: '1', keyPart: 'same', effectKey: 'e', ensureAccounts: false, source: { kind: 'workflow' } };
      const lines = [{ account: 'shop', bucket: 'available', amountMinor: '-7', templated: false }, { account: 'shop', bucket: 'held', amountMinor: '7', templated: false }];
      const first = await db.withTenant(ctx, (tx) => svc.post(tx, ctx, { ...base, lines }));
      expect(first.replayed).toBe(false);
      const same = await db.withTenant(ctx, (tx) => svc.post(tx, ctx, { ...base, lines }));
      expect(same.replayed).toBe(true);
      await expect(db.withTenant(ctx, (tx) => svc.post(tx, ctx, { ...base, lines, kind: 'transfer' }))).rejects.toMatchObject({ code: 'idempotency_mismatch' });
    });
  });

  describe('kind reversal (wb#1023)', () => {
    const undo = (over: Record<string, unknown> = {}): CommitEffect => ({ key: 'undo', kind: 'ledger_post', table: '', ledger: { kind: 'reversal', reverses: 'pay', reason: 'waived', ...over } }) as CommitEffect;
    /** start -charge-> mid; `charge2` posts again, `revert` undoes, both stay in mid. */
    const waiver = async (charge: CommitEffect[], revert: CommitEffect[]): Promise<string> => {
      const { workflowId } = await makeWorkflow(ws, 'alice', {
        key: `lpr_${++n}`,
        states: [st('start', 'initial'), st('mid', 'normal'), st('done', 'final')],
        transitions: [
          { key: 'charge', name: 'Charge', fromStateKey: 'start', toStateKey: 'mid', commitEffects: charge },
          { key: 'skip', name: 'Skip', fromStateKey: 'start', toStateKey: 'mid' },
          { key: 'charge2', name: 'Charge again', fromStateKey: 'mid', toStateKey: 'mid', commitEffects: charge },
          { key: 'revert', name: 'Revert', fromStateKey: 'mid', toStateKey: 'mid', commitEffects: revert },
          { key: 'finish', name: 'Finish', fromStateKey: 'mid', toStateKey: 'done' },
        ],
      });
      return ((await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {} })).body as RunDTO).id;
    };
    const ledgerOf = (run: string) =>
      adminSql<{ id: string; kind: string; reverses: string | null; idempotency_key: string; reason: string | null; source: Record<string, any> }>(
        `select id, kind, reverses, idempotency_key, reason, source from ledger_entries where workspace_id = $1 and run_id = $2 order by seq`,
        [ws, run],
      );
    const net = (run: string) =>
      adminSql<{ account_id: string; s: string }>(
        `select l.account_id, l.bucket_id, sum(l.amount_minor)::text s from ledger_lines l join ledger_entries e on e.id = l.entry_id where e.workspace_id = $1 and e.run_id = $2 group by 1, 2 having sum(l.amount_minor) <> 0`,
        [ws, run],
      );

    test('a later move reverses the earlier post: linked to it, exactly negated, the books net to zero', async () => {
      const run = await waiver([post()], [undo()]);
      expect((await fire(run, 'charge')).status).toBe(200);
      const move = await lockVersion(run);
      const r = await fire(run, 'revert');
      expect([r.status, (r.body as TransitionResult).committed]).toEqual([200, true]);
      const [charge, back, ...rest] = await ledgerOf(run);
      expect(rest).toHaveLength(0);
      expect(back).toMatchObject({ kind: 'reversal', reverses: charge.id, idempotency_key: `wf:${run}:${move}:undo`, reason: 'waived' });
      expect(back.source).toMatchObject({ kind: 'workflow', transitionKey: 'revert', effectKey: 'undo' });
      expect(await net(run)).toEqual([]);
    });

    test('a second revert is refused and rolls the move back, also when an older post of that key is still live', async () => {
      const run = await waiver([post()], [undo()]);
      for (const k of ['charge', 'charge2', 'revert']) expect((await fire(run, k)).status).toBe(200);
      const before = await ledgerOf(run);
      expect(before.map((e) => e.kind)).toEqual(['posting', 'posting', 'reversal']);
      expect(before[2].reverses).toBe(before[1].id); // the newest post
      const v = await lockVersion(run);
      const r = await fire(run, 'revert');
      expect([r.status, JSON.stringify(r.body).includes('ledger_already_reversed')]).toEqual([409, true]);
      expect(await ledgerOf(run)).toEqual(before);
      expect(await lockVersion(run)).toBe(v);
    });

    test('nothing posted under that key: the move is refused, and another run\'s post is never touched', async () => {
      const charged = await waiver([post()], [undo()]);
      expect((await fire(charged, 'charge')).status).toBe(200);
      const run = await waiver([post()], [undo()]);
      expect((await fire(run, 'skip')).status).toBe(200);
      const r = await fire(run, 'revert');
      expect([r.status, JSON.stringify(r.body).includes('ledger_reversal_not_found')]).toEqual([422, true]);
      expect(await ledgerOf(run)).toEqual([]);
      expect((await ledgerOf(charged)).map((e) => e.kind)).toEqual(['posting']);
    });

    test('a charge after a revert can be reverted again', async () => {
      const run = await waiver([post()], [undo()]);
      for (const k of ['charge', 'revert', 'charge2', 'revert']) expect((await fire(run, k)).status).toBe(200);
      const e = await ledgerOf(run);
      expect(e.map((x) => x.reverses)).toEqual([null, e[0].id, null, e[2].id]);
      expect(await net(run)).toEqual([]);
    });

    test('a down payment (dp: key) is found by its key part too', async () => {
      const dp = post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-500' }, { account: 'dpc', bucket: 'down_payment', amount: '500' }] }, 'dep');
      const run = await waiver([dp], [undo({ reverses: 'dep' })]);
      expect((await fire(run, 'charge')).status).toBe(200);
      expect((await fire(run, 'revert')).status).toBe(200);
      expect((await ledgerOf(run)).map((e) => e.kind)).toEqual(['down_payment', 'reversal']);
      expect(await net(run)).toEqual([]);
    });

    test('a dry run shows the reversal and writes nothing', async () => {
      const run = await waiver([post()], [undo()]);
      expect((await fire(run, 'charge')).status).toBe(200);
      const r = await fire(run, 'revert', { dryRun: true });
      expect(r.status).toBe(200);
      expect((r.body as TransitionResult).steps.find((s) => s.key === 'effect:undo')?.planned?.inputs).toMatchObject({ kind: 'reversal', reverses: 'pay', reason: 'waived' });
      expect(await ledgerOf(run)).toHaveLength(1);
    });
  });

  test('the same transition taken in two moves posts twice, under two different keys', async () => {
    const before = (await entries()).length;
    const { run } = await flow([post({}, 'pay')]);
    expect((await fire(run, 'go')).status).toBe(200);
    expect((await fire(run, 'again')).status).toBe(200);
    expect((await fire(run, 'again')).status).toBe(200);
    const mine = (await entries()).filter((x) => x.run_id === run);
    expect(mine).toHaveLength(3);
    expect(new Set(mine.map((x) => x.idempotency_key)).size).toBe(3);
    expect((await entries()).length).toBe(before + 3);
  });

  test('a forced RowChanged retry before commit posts once, under the key of the move that committed', async () => {
    const { run } = await flow([post()]);
    let bumped = false;
    hooks.afterPreCommit = async () => {
      if (bumped) return;
      bumped = true;
      await adminSql(`update workflow_runs set lock_version = lock_version + 1 where id = $1`, [run]);
    };
    const start = await lockVersion(run);
    expect((await fire(run, 'go')).status).toBe(200);
    expect(bumped).toBe(true);
    const mine = (await entries()).filter((x) => x.run_id === run);
    expect(mine.map((x) => x.idempotency_key)).toEqual([`wf:${run}:${start + 1}:pay`]);
  });

  test('a rejected post rolls the whole move back: state, earlier effects and ledger', async () => {
    const logs = (await makeTable(ws, 'alice', `lpe_logs_${++n}`, [colReq('text', { key: 'a' })])).id;
    const rows = async (): Promise<number> => {
      const [meta] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [logs]);
      return Number((await adminSql<{ c: string }>(`select count(*) c from ${dataSchemaOf(ws)}."${meta.physical_name}"`))[0].c);
    };
    // shop holds 500+ from the earlier tests; debiting more than it holds is refused by the ledger
    const over = post({ lines: [{ account: 'shop', bucket: 'available', amount: '-999999999' }, { account: '@pool', bucket: 'available', amount: '999999999' }] }, 'pay');
    const { run } = await flow([{ key: 'log', kind: 'create_row', table: logs, values: { a: 'x' } } as CommitEffect, over]);
    const before = (await entries()).length;
    const r = await fire(run, 'go');
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(r.body)).toContain('pay');
    expect(await stateOf(run)).toBe('start');
    expect(await rows()).toBe(0);
    expect((await entries()).length).toBe(before);
  });

  test('a templated account that does not exist at run time rolls the move back', async () => {
    const { run } = await flow([post({ lines: [{ account: '@pool', bucket: 'available', amount: '-5' }, { account: 'ghost:{{run.id}}', bucket: 'available', amount: '5' }] })]);
    const r = await fire(run, 'go');
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('ledger_account_unknown');
    expect(JSON.stringify(r.body)).not.toContain('ghost:');
    expect(await stateOf(run)).toBe('start');
    expect((await entries()).filter((x) => x.run_id === run)).toHaveLength(0);
  });

  test('{expr} amounts post; an amount that is not an integer fails and rolls back', async () => {
    const ok = await flow([post({ lines: [{ account: '@pool', bucket: 'available', amount: { expr: { '*': [40, -1] } } }, { account: 'cust', bucket: 'available', amount: { expr: { '+': [30, 10] } } }] })]);
    expect((await fire(ok.run, 'go')).status).toBe(200);
    expect(await balance('cust')).toBe('40');
    const bad = await flow([post({ lines: [{ account: '@pool', bucket: 'available', amount: { expr: { '/': [-10, 4] } } }, { account: 'cust', bucket: 'available', amount: { expr: { '/': [10, 4] } } }] })]);
    const r = await fire(bad.run, 'go');
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('amount_not_integer_minor_units');
    expect(await stateOf(bad.run)).toBe('start');
    expect(await balance('cust')).toBe('40');
  });

  test('a false condition skips the effect and posts nothing', async () => {
    const { run } = await flow([post({}, 'pay', { condition: { '==': [1, 2] } })]);
    const r = await fire(run, 'go');
    expect(r.status).toBe(200);
    expect((r.body as TransitionResult).steps.find((s) => s.key === 'effect:pay')?.status).toBe('skipped');
    expect((await entries()).filter((x) => x.run_id === run)).toHaveLength(0);
  });

  test('ensureAccounts creates a missing ordinary account once, audited with the run and effect', async () => {
    const { run } = await flow([post({ ensureAccounts: true, lines: [{ account: 'cust', bucket: 'available', amount: '-7' }, { account: 'driver:{{run.id}}', bucket: 'available', amount: '7' }] })]);
    expect((await fire(run, 'go')).status).toBe(200);
    expect((await fire(run, 'again')).status).toBe(200);
    const acct = await adminSql<{ id: string; system: boolean }>(`select id, system from ledger_accounts where workspace_id = $1 and key = $2`, [ws, `driver:${run}`]);
    expect(acct).toHaveLength(1);
    expect(acct[0].system).toBe(false);
    const audit = await adminSql<{ data: Record<string, any> }>(`select data from audit_log where workspace_id = $1 and action = 'ledger.account.ensure' and target_id = $2`, [ws, acct[0].id]);
    expect(audit).toHaveLength(1);
    expect(audit[0].data).toMatchObject({ accountKey: `driver:${run}`, runId: run, effectKey: 'pay' });
    expect(await balance(`driver:${run}`)).toBe('14');
  });

  test('a template that renders an @ account is refused at run time, nothing is created or posted', async () => {
    const { run } = await flow([post({ ensureAccounts: false, lines: [{ account: '@pool', bucket: 'available', amount: '-5' }, { account: { expr: { cat: ['@', 'pool'] } }, bucket: 'available', amount: '5' }] })]);
    const r = await fire(run, 'go');
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('ledger_account_system');
    expect((await entries()).filter((x) => x.run_id === run)).toHaveLength(0);
  });

  test('another workspace\'s account is not reachable: the post is scoped to the run\'s workspace', async () => {
    await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,'zed_only','Z')`, [other]);
    const { run } = await flow([post({ lines: [{ account: '@pool', bucket: 'available', amount: '-5' }, { account: '{{run.workflowKey}}-zed_only', bucket: 'available', amount: '5' }] })]);
    expect((await fire(run, 'go')).status).toBe(422);
    expect((await adminSql<{ n: string }>(`select count(*) n from ledger_entries where workspace_id = $1`, [other]))[0].n).toBe('0');
  });

  test('a dry run lists the lines and the key preview, writes no entry and takes no counter', async () => {
    const { run } = await flow([post({ reason: 'r' })]);
    const before = await adminSql<{ n: string }>(`select count(*) n from ledger_entries where workspace_id = $1`, [ws]);
    const counter = await adminSql<{ s: string }>(`select coalesce(max(seq),0)::text s from ledger_entries where workspace_id = $1`, [ws]);
    const move = await lockVersion(run);
    const r = await fire(run, 'go', { dryRun: true });
    expect([r.status, (r.body as TransitionResult).committed]).toEqual([200, false]);
    const step = (r.body as TransitionResult).steps.find((s) => s.key === 'effect:pay');
    expect(step).toMatchObject({ status: 'skipped', planned: { emitOn: 'transition', target: 'ledger_post' } });
    expect(step?.planned?.inputs).toEqual({ key: `wf:{run_id}:${move}:pay`, reason: 'r', lines: [{ account: '@pool', bucket: 'available', amountMinor: '-500' }, { account: 'shop', bucket: 'available', amountMinor: '500' }] });
    expect((await adminSql<{ n: string }>(`select count(*) n from ledger_entries where workspace_id = $1`, [ws]))[0].n).toBe(before[0].n);
    expect((await adminSql<{ s: string }>(`select coalesce(max(seq),0)::text s from ledger_entries where workspace_id = $1`, [ws]))[0].s).toBe(counter[0].s);
    expect(await stateOf(run)).toBe('start');
  });

  test('a dry run with an amount that does not render is a failed step, not an error', async () => {
    const { run } = await flow([post({ lines: [{ account: '@pool', bucket: 'available', amount: { expr: { '/': [-10, 4] } } }, { account: 'cust', bucket: 'available', amount: '{{run.id}}' }] })]);
    const r = await fire(run, 'go', { dryRun: true });
    expect(r.status).toBe(200);
    const step = (r.body as TransitionResult).steps.find((s) => s.key === 'effect:pay');
    expect(step?.status).toBe('failed');
    expect(step?.planned).toBeUndefined();
  });

  /** A pad table with a system-only `touch` that posts `lines`, and a task table whose `go` fires it for the pad named in the row. */
  const padAndTask = async (lines: unknown[]) => {
    const pads = (await makeTable(ws, 'alice', `lpe_pads_${++n}`, [colReq('text', { key: 'code', unique: true })])).id;
    const tasks = (await makeTable(ws, 'alice', `lpe_tasks_${++n}`, [colReq('text', { key: 'code', unique: true }), colReq('text', { key: 'pad' })])).id;
    await makeWorkflow(ws, 'alice', {
      key: `lpe_pad_${++n}`,
      states: [st('free', 'initial'), st('taken', 'final')],
      transitions: [{ key: 'touch', name: 'Touch', fromStateKey: 'free', toStateKey: 'taken', systemOnly: true, commitEffects: [post({ lines }, 'cpay')] }],
      binding: { tableId: pads, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    await makeWorkflow(ws, 'alice', {
      key: `lpe_task_${++n}`,
      states: [st('start', 'initial'), st('ready', 'final')],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'ready', commitEffects: [{ key: 'f', kind: 'fire_transition', table: pads, target: { lookup: { column: 'code', value: '{{row.pad}}' } }, transitionKey: 'touch' } as CommitEffect] }],
      binding: { tableId: tasks, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const statusCol = async (tableId: string): Promise<string> => ((await as('alice').get(`/v1/tables/${tableId}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    return async (code: string) => {
      const p = (await as('alice').post(`/v1/tables/${pads}/rows`).send({ values: { code } })).body as { id: string };
      expect((await as('alice').post(`/v1/tables/${pads}/rows/${p.id}/runs/${await statusCol(pads)}`).send({ input: {} })).status).toBe(201);
      const task = (await as('alice').post(`/v1/tables/${tasks}/rows`).send({ values: { code: `t_${code}`, pad: code } })).body as { id: string };
      const run = (await as('alice').post(`/v1/tables/${tasks}/rows/${task.id}/runs/${await statusCol(tasks)}`).send({ input: {} })).body as RunDTO;
      const padRun = (await adminSql<{ id: string }>(`select id from workflow_runs where workspace_id = $1 and row_id = $2`, [ws, p.id]))[0].id;
      return { run: run.id, padRun, res: await fire(run.id, 'go') };
    };
  };

  test('a ledger_post effect of a fired child posts under the child run', async () => {
    const go = await padAndTask([{ account: '@pool', bucket: 'available', amount: '-3' }, { account: 'shop', bucket: 'available', amount: '3' }]);
    const good = await go('p1');
    expect(good.res.status).toBe(200);
    const posted = (await entries()).filter((x) => x.run_id === good.padRun);
    expect(posted).toHaveLength(1);
    expect(posted[0].source).toMatchObject({ kind: 'workflow', transitionKey: 'touch', effectKey: 'cpay' });
    expect(posted[0].idempotency_key.startsWith(`wf:${good.padRun}:`)).toBe(true);
  });

  test('a post rejected in a fired child rolls the parent move and the child back', async () => {
    const go = await padAndTask([{ account: '@pool', bucket: 'available', amount: '-3' }, { account: 'nobody', bucket: 'available', amount: '3' }].map((l, i) => (i === 1 ? { ...l, account: 'ghost:{{row.code}}' } : l)));
    const before = (await entries()).length;
    const bad = await go('p2');
    expect(bad.res.status).toBe(422);
    expect(await stateOf(bad.run)).toBe('start');
    expect(await stateOf(bad.padRun)).toBe('free');
    expect((await entries()).length).toBe(before);
  });

  test('start effects of a binding post under the new run', async () => {
    const tbl = (await makeTable(ws, 'alice', `lpe_start_${++n}`, [colReq('text', { key: 'code' })])).id;
    await makeWorkflow(ws, 'alice', {
      key: `lpe_start_wf_${++n}`,
      states: [st('open', 'initial'), st('closed', 'final')],
      transitions: [{ key: 'close', name: 'Close', fromStateKey: 'open', toStateKey: 'closed' }],
      binding: { tableId: tbl, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', startEffects: [post({}, 'spay')] },
    });
    const row = (await as('alice').post(`/v1/tables/${tbl}/rows`).send({ values: { code: 'a' } })).body as { id: string };
    const col = ((await as('alice').get(`/v1/tables/${tbl}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    const r = await as('alice').post(`/v1/tables/${tbl}/rows/${row.id}/runs/${col}`).send({ input: {} });
    expect(r.status).toBe(201);
    const run = (r.body as RunDTO).id;
    const mine = (await entries()).filter((x) => x.run_id === run);
    expect(mine).toHaveLength(1);
    expect(mine[0].idempotency_key.startsWith(`wf:${run}:`)).toBe(true);
    expect(mine[0].source).toMatchObject({ effectKey: 'spay' });
  });

  test('a start effect and the first move may use the same effect key: different moves, different entries', async () => {
    const tbl = (await makeTable(ws, 'alice', `lpe_collide_${++n}`, [colReq('text', { key: 'code' })])).id;
    await makeWorkflow(ws, 'alice', {
      key: `lpe_collide_wf_${++n}`,
      states: [st('open', 'initial'), st('closed', 'final')],
      transitions: [{ key: 'close', name: 'Close', fromStateKey: 'open', toStateKey: 'closed', commitEffects: [post({}, 'pay')] }],
      binding: { tableId: tbl, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', startEffects: [post({}, 'pay')] },
    });
    const row = (await as('alice').post(`/v1/tables/${tbl}/rows`).send({ values: { code: 'a' } })).body as { id: string };
    const col = ((await as('alice').get(`/v1/tables/${tbl}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    const run = ((await as('alice').post(`/v1/tables/${tbl}/rows/${row.id}/runs/${col}`).send({ input: {} })).body as RunDTO).id;
    const r = await fire(run, 'close');
    expect(r.status).toBe(200);
    const keys = (await entries()).filter((x) => x.run_id === run).map((x) => x.idempotency_key);
    expect(keys).toHaveLength(2);
    expect(keys).toContain(`wf:${run}:start:pay`);
    expect(new Set(keys).size).toBe(2);
  });

  test('a repeat of a fire with the same Idempotency-Key answers from the first and posts once', async () => {
    const { run } = await flow([post()]);
    const send = () => as('alice').post(`/v1/runs/${run}/transitions/go`).set('Idempotency-Key', `lpe-${run}`).send({ input: {} });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBeLessThan(500);
    expect((await entries()).filter((x) => x.run_id === run)).toHaveLength(1);
  });

  test('two simultaneous fires of one run: one move wins, one entry', async () => {
    const { run } = await flow([post()]);
    const rs = await Promise.all([fire(run, 'go'), fire(run, 'go'), fire(run, 'go')]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.every((r) => r.status < 500)).toBe(true);
    expect((await entries()).filter((x) => x.run_id === run)).toHaveLength(1);
  });
});
