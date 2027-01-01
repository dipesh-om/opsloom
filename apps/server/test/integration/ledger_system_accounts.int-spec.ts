// A workspace has its ledger system accounts (key starts with `@`, system = true) from creation: nothing else can create
// them, and a workflow ledger_post that names `@external` cannot publish without it. An after-insert trigger on workspaces
// (so API creation, seeds and SQL inserts alike) calls private.ensure_ledger_system_accounts, whose list has one line per account.
import { randomUUID } from 'node:crypto';
import type { CommitEffect } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, adminTx } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const toExternal = (): CommitEffect =>
  ({
    key: 'p',
    kind: 'ledger_post',
    table: '',
    ledger: { lines: [{ account: 'cust', bucket: 'available', amount: '-500' }, { account: '@external', bucket: 'available', amount: '500' }] },
  }) as CommitEffect;

describe('[integrations] ledger system accounts', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;
  const systemAccounts = (w: string) =>
    adminSql<{ key: string; label: string; system: boolean }>(`select key, label, system from ledger_accounts where workspace_id = $1 and system order by key`, [w]);
  const money = async (w: string) =>
    (await adminSql<{ e: string; l: string; b: string }>(
      `select (select count(*) from ledger_entries where workspace_id = $1)::text e, (select count(*) from ledger_lines where workspace_id = $1)::text l,
              (select coalesce(sum(balance_minor), 0) || ':' || count(*) from ledger_balances where workspace_id = $1)::text b`,
      [w],
    ))[0]!;
  const ensure = (w: string) => adminSql(`select private.ensure_ledger_system_accounts($1::uuid)`, [w]);
  const draftWith = async (w: string, effects: CommitEffect[]): Promise<string> => {
    const wf = await as('alice').post(`/v1/workspaces/${w}/workflows`).send({ key: `sa_${++n}`, name: 'sa' });
    const versionId = (wf.body as { versions: { id: string; status: string }[] }).versions.find((v) => v.status === 'draft')!.id;
    const g = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
    for (const s of g.states) await as('alice').delete(`/v1/states/${s.id}`);
    for (const s of [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }]) await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send(s);
    const tr = await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', commitEffects: effects });
    expect(tr.status).toBe(201);
    return versionId;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available')`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,'cust','Cust')`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('[core] a new workspace has the @external system account', async () => {
    expect(await systemAccounts(ws)).toEqual([{ key: '@external', label: 'External', system: true }]);
  });

  test('[core] running the ensure function again leaves exactly one @external', async () => {
    await ensure(ws);
    await ensure(ws);
    expect(await systemAccounts(ws)).toHaveLength(1);
  });

  test('[core] the ensure function adds @external to a workspace that lacks it and touches no balance, entry or line', async () => {
    const w = (await makeWorkspace('alice')).id;
    await adminTx(async (q) => {
      await q(`set local session_replication_role = replica`); // ledger_no_delete forbids the delete
      await q(`delete from ledger_accounts where workspace_id = $1 and key = '@external'`, [w]);
    });
    expect(await systemAccounts(w)).toEqual([]);
    const before = await money(w);
    await ensure(w);
    expect(await systemAccounts(w)).toEqual([{ key: '@external', label: 'External', system: true }]);
    expect(await money(w)).toEqual(before);
  });

  test('[core] POST /ledger/accounts still refuses an @ key: the platform makes system accounts, a caller cannot', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/ledger/accounts`).send({ key: '@mine', label: 'Mine' });
    expect([r.status, r.body.details?.reason]).toEqual([422, 'ledger_account_system_key']);
    expect(await systemAccounts(ws)).toHaveLength(1);
  });

  test('[core] a workflow ledger_post with an @external line publishes on a fresh workspace', async () => {
    const w = (await makeWorkspace('alice')).id; // its own workspace: only the creation path can have given it the account
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available')`, [w]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,'cust','Cust')`, [w]);
    const v = await draftWith(w, [toExternal()]);
    const r = await as('alice').post(`/v1/workflow-versions/${v}/publish`);
    expect([r.status, r.body.code]).toEqual([200, undefined]);
  });

  test('[core] the same publish is refused ledger_account_unknown while the account is absent', async () => {
    const w = (await makeWorkspace('alice')).id;
    await adminTx(async (q) => {
      await q(`set local session_replication_role = replica`);
      await q(`delete from ledger_accounts where workspace_id = $1 and key = '@external'`, [w]);
    });
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available')`, [w]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,'cust','Cust')`, [w]);
    try {
      const v = await draftWith(w, [toExternal()]);
      const r = await as('alice').post(`/v1/workflow-versions/${v}/publish`);
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect((r.body.details?.problems ?? []).map((p: { code: string }) => p.code)).toContain('ledger_account_unknown');
    } finally {
      await ensure(w); // this workspace goes back to what every workspace has
    }
  });

  test('[core] a workspace inserted by plain SQL, as a seed does, has @external', async () => {
    const id = randomUUID();
    const [{ owner_id }] = await adminSql<{ owner_id: string }>(`select owner_id from workspaces where id = $1`, [ws]);
    await adminSql(`insert into public.workspaces (id, name, slug, key, owner_id) values ($1, 'Seeded', $2, $3, $4)`, [id, `sa-${id.slice(0, 8)}`, `sa_${id.slice(0, 8)}`, owner_id]);
    try {
      expect(await systemAccounts(id)).toEqual([{ key: '@external', label: 'External', system: true }]);
    } finally {
      await adminSql(`delete from public.workspaces where id = $1`, [id]).catch(() => undefined);
    }
  });

  test('[core] the seeded workspaces have @external', async () => {
    // the seeded workspaces this stack has: the dev seed's two slugs and the demo seed's workspace (the one carrying a seed marker); a stack may have only some of them
    const rows = await adminSql<{ slug: string; has: boolean }>(
      `select w.slug, exists (select 1 from public.ledger_accounts a where a.workspace_id = w.id and a.key = '@external' and a.system) as has
         from public.workspaces w where w.slug in ('acme', 'globex-test') or w.settings ?| array['demoSeed', 'sampleOpsSeed'] order by w.slug`,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => !r.has)).toEqual([]);
  });
});
