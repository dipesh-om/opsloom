import { type InflowSync, type InflowSyncInput, INFLOW_SCHEDULE_PRESETS, type TableDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setGrant } from '../support/factories';
import { as } from '../support/http';
import { makeConnection } from '../support/inflow';
import { readSecret, secretCount } from '../support/secrets';

describe('[inflow] syncs', () => {
  let t: TestApp;
  let ws: string;
  let table: TableDTO;
  let connId: string;
  let hookConnId: string;
  let col: Record<string, string>;
  const otherWs: string[] = [];

  const input = (over: Partial<InflowSyncInput> = {}): InflowSyncInput => ({
    connectionId: connId,
    name: 'S',
    stream: 'endpoint',
    params: {},
    filters: null,
    trigger: 'manual',
    scheduleCron: null,
    mapping: [{ source: '$.name', columnId: col.name! }],
    upsertKeyColumnId: null,
    mode: 'full',
    cursorField: null,
    onDelete: 'keep',
    enabled: true,
    ...over,
  });
  const post = (body: unknown, user: 'bob' | 'carol' = 'bob', tableId = table.id) => as(user).post(`/v1/tables/${tableId}/inflow/syncs`).send(body as object);
  const createSync = async (over: Partial<InflowSyncInput> = {}): Promise<InflowSync> => {
    const r = await post(input(over));
    expect(r.status).toBe(201);
    return r.body as InflowSync;
  };
  interface DbSync { next_run_at: Date | null; cursor_value: string | null; webhook_secret_hash: string | null; created_by: string | null }
  const row = async (id: string): Promise<DbSync> => (await adminSql<DbSync>('select * from inflow_syncs where id=$1', [id]))[0]!;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    table = await makeTable(ws, 'alice', 'sync_target', [
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'plain', label: 'Plain' }),
    ]);
    col = Object.fromEntries(table.columns.map((c) => [c.key, c.id]));
    connId = (await makeConnection(ws, { connectorKey: 'rest', name: 'ERP', config: { baseUrl: 'https://api.example.com', auth: 'none' } })).id;
    hookConnId = (await makeConnection(ws, { connectorKey: 'webhook', name: 'Hook', config: {} })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('create a scheduled incremental rest sync; next_run_at is set', async () => {
    const s = await createSync({ trigger: 'schedule', scheduleCron: INFLOW_SCHEDULE_PRESETS.every_15_minutes, mode: 'incremental', cursorField: 'updated_at' });
    expect(s).toMatchObject({ trigger: 'schedule', enabled: true, cursorValue: null, webhookUrl: null, tableId: table.id });
    const r = await row(s.id);
    expect(r.next_run_at).not.toBeNull();
    expect(r.next_run_at!.getUTCMinutes() % 15).toBe(0);
    expect(r.created_by).not.toBeNull();
    expect((await adminSql(`select data from audit_log where action = 'inflow_sync.created' and target_id = $1`, [s.id])).length).toBe(1);
  });

  test('GET lists the table syncs; the response never carries the webhook hash', async () => {
    const s = await createSync({ name: 'listed' });
    const r = await as('bob').get(`/v1/tables/${table.id}/inflow/syncs`).expect(200);
    expect((r.body as InflowSync[]).map((x) => x.id)).toContain(s.id);
    expect(JSON.stringify(r.body)).not.toMatch(/webhook_secret_hash|webhookSecretHash/);
  });

  test('a mapping with a type error → 422 type_mismatch with boundary inflow.mapping', async () => {
    // (source-vs-column typing needs a stream `recordSchema`, covered with transforms below.) A mapping onto a system column is always a mismatch.
    const sys = table.columns.find((c) => c.isSystem)!;
    const r = await post(input({ mapping: [{ source: '$.name', columnId: sys.id }] }));
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'type_mismatch', details: { boundary: 'inflow.mapping' } });
  });

  test('a mapping onto an unknown column → 422 type_mismatch', async () => {
    const r = await post(input({ mapping: [{ source: '$.name', columnId: '00000000-0000-4000-8000-000000000001' }] }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('type_mismatch');
  });

  test('upsert key column that is not unique → 409 upsert_key_not_ready (Rev 7b F10; was 422 invalid_config)', async () => {
    const r = await post(input({ upsertKeyColumnId: col.plain! }));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'upsert_key_not_ready', details: { columnKey: 'plain', unique: false } });
  });

  test('a unique, ready upsert key saves', async () => {
    const s = await createSync({ upsertKeyColumnId: col.ext_id! });
    expect(s.upsertKeyColumnId).toBe(col.ext_id);
  });

  test('Rev 7b F10: upsert key whose unique index is still building → 409 upsert_key_not_ready at save', async () => {
    await adminSql(`update data_columns set "unique" = true, index_status = 'building' where table_id=$1 and key='ext_id'`, [table.id]);
    try {
      const r = await post(input({ upsertKeyColumnId: col.ext_id! }));
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'upsert_key_not_ready', details: { columnKey: 'ext_id', indexStatus: 'building' } });
    } finally {
      await adminSql(`update data_columns set index_status = 'ready' where table_id=$1 and key='ext_id'`, [table.id]);
    }
  });

  describe('matchBy on a link column', () => {
    let drawdowns: TableDTO;
    let instalments: TableDTO;
    let inst: Record<string, string>;
    let draw: Record<string, string>;
    beforeAll(async () => {
      drawdowns = await makeTable(ws, 'alice', 'drawdowns', [
        colReq('text', { key: 'reference', label: 'Reference', unique: true }),
        colReq('text', { key: 'note', label: 'Note' }),
      ]);
      draw = Object.fromEntries(drawdowns.columns.map((c) => [c.key, c.id]));
      instalments = await makeTable(ws, 'alice', 'instalments', [
        colReq('text', { key: 'label', label: 'Label' }),
        colReq('link', { key: 'drawdown', label: 'Drawdown', linkTableId: drawdowns.id }),
      ]);
      inst = Object.fromEntries(instalments.columns.map((c) => [c.key, c.id]));
    });
    const onInstalments = (matchColumnId: string | undefined, target = 'drawdown') =>
      input({ mapping: [{ source: '$.ref', columnId: inst[target]!, ...(matchColumnId ? { matchBy: { columnId: matchColumnId } } : {}) }] });

    test('a unique, ready match column saves and the mapping round-trips', async () => {
      const r = await post(onInstalments(draw.reference), 'bob', instalments.id);
      expect(r.status).toBe(201);
      expect((r.body as InflowSync).mapping[0]).toMatchObject({ columnId: inst.drawdown, matchBy: { columnId: draw.reference } });
    });

    test('matchBy on a column that is not a link → 422 invalid_config at mapping[0].matchBy', async () => {
      const r = await post(onInstalments(draw.reference, 'label'), 'bob', instalments.id);
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_config', details: { field: 'mapping[0].matchBy' } });
    });

    test('a webhook sync cannot use matchBy (a delivery has no lookup step) → 422 at mapping[0].matchBy', async () => {
      const r = await post(
        { ...onInstalments(draw.reference), connectionId: hookConnId, stream: 'payload', trigger: 'webhook', mode: 'incremental' },
        'bob',
        instalments.id,
      );
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_config', details: { field: 'mapping[0].matchBy' } });
    });

    test('a match column that is not unique → 422 invalid_config', async () => {
      const r = await post(onInstalments(draw.note), 'bob', instalments.id);
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_config', details: { field: 'mapping[0].matchBy' } });
    });
  });

  test('Rev 7b F10: PATCH that keeps an upsert key re-checks it (index went failed after save)', async () => {
    const s = await createSync({ upsertKeyColumnId: col.ext_id! });
    await adminSql(`update data_columns set index_status = 'failed' where table_id=$1 and key='ext_id'`, [table.id]);
    try {
      const r = await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ name: 'renamed' });
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'upsert_key_not_ready', details: { indexStatus: 'failed' } });
    } finally {
      await adminSql(`update data_columns set index_status = 'ready' where table_id=$1 and key='ext_id'`, [table.id]);
    }
  });

  test('incremental without a cursorField → 422 invalid_config', async () => {
    const r = await post(input({ mode: 'incremental' }));
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_config', details: { field: 'cursorField' } });
  });

  test('schedule trigger needs a valid five-field cron; a cron on a manual sync is refused', async () => {
    expect((await post(input({ trigger: 'schedule', scheduleCron: null }))).body.code).toBe('invalid_config');
    expect((await post(input({ trigger: 'schedule', scheduleCron: '* * * * * *' }))).body.code).toBe('invalid_config');
    expect((await post(input({ trigger: 'manual', scheduleCron: '*/5 * * * *' }))).body.code).toBe('invalid_config');
  });

  test('webhook trigger requires incremental + onDelete keep; unknown stream or connection → invalid_config', async () => {
    expect((await post(input({ connectionId: hookConnId, stream: 'payload', trigger: 'webhook', mode: 'full' }))).status).toBe(422);
    expect((await post(input({ connectionId: hookConnId, stream: 'payload', trigger: 'webhook', mode: 'incremental', onDelete: 'mark' }))).status).toBe(422);
    const ok = await post(input({ connectionId: hookConnId, stream: 'payload', trigger: 'webhook', mode: 'incremental' }));
    expect(ok.status).toBe(201);
    expect(ok.body.webhookUrl).toContain(`/v1/inflow/webhooks/${ok.body.id}`);
    expect((await post(input({ stream: 'nope' }))).body.code).toBe('invalid_config');
    expect((await post(input({ connectionId: '00000000-0000-4000-8000-000000000001' }))).body.code).toBe('invalid_config');
    expect((await post(input({ connectionId: null }))).body.code).toBe('invalid_config');
  });

  test('csv and webhook connections take no schedule, and "Run now" is refused for them (422 invalid_config)', async () => {
    const csvConnId = (await makeConnection(ws, { connectorKey: 'csv', name: 'Csv', config: {} })).id;
    for (const [connectionId, stream] of [[csvConnId, 'file'], [hookConnId, 'payload']] as const) {
      const r = await post(input({ connectionId, stream, trigger: 'schedule', scheduleCron: '*/15 * * * *' }));
      expect([r.status, r.body.code]).toEqual([422, 'invalid_config']);
    }
    const hook = await post(input({ connectionId: hookConnId, stream: 'payload', trigger: 'webhook', mode: 'incremental' }));
    const csv = await post(input({ connectionId: csvConnId, stream: 'file' }));
    for (const s of [hook, csv]) {
      expect(s.status).toBe(201);
      const r = await as('bob').post(`/v1/inflow/syncs/${s.body.id}/run`);
      expect([r.status, r.body.code]).toEqual([422, 'invalid_config']);
    }
  });

  test('a connection of another workspace is refused', async () => {
    const other = (await makeWorkspace('zed')).id;
    otherWs.push(other);
    const foreign = await makeConnection(other, { connectorKey: 'rest', name: 'F', config: { baseUrl: 'https://x.example.com', auth: 'none' } }, { by: 'zed' });
    const r = await post(input({ connectionId: foreign.id }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_config');
  });

  test('max_syncs quota: the syncs beyond the limit → 429 quota_exceeded', async () => {
    const w = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const tbl = await makeTable(w, 'alice', 'quota_t', [colReq('text', { key: 'name', label: 'Name' })]);
    const c = await makeConnection(w, { connectorKey: 'rest', name: 'Q', config: { baseUrl: 'https://q.example.com', auth: 'none' } });
    await adminSql('update workspace_quotas set max_syncs = 1 where workspace_id = $1', [w]);
    const body = input({ connectionId: c.id, mapping: [] });
    expect((await post(body, 'bob', tbl.id)).status).toBe(201);
    const r = await post(body, 'bob', tbl.id);
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ code: 'quota_exceeded', details: { quota: 'max_syncs', limit: 1 } });
  });

  test('concurrent creates cannot exceed max_syncs', async () => {
    const w = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const tbl = await makeTable(w, 'alice', 'quota_c', [colReq('text', { key: 'name', label: 'Name' })]);
    const c = await makeConnection(w, { connectorKey: 'rest', name: 'Q', config: { baseUrl: 'https://q.example.com', auth: 'none' } });
    await adminSql('update workspace_quotas set max_syncs = 2 where workspace_id = $1', [w]);
    const rs = await Promise.all(Array.from({ length: 5 }, () => post(input({ connectionId: c.id, mapping: [] }), 'bob', tbl.id)));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(2);
    expect(rs.filter((r) => r.status === 429)).toHaveLength(3);
  });

  test('webhook-secret returns the secret once with the public URL; stored hash is bcrypt, plaintext is in the secret store only (encrypted)', async () => {
    const wh = await as('bob')
      .post(`/v1/tables/${table.id}/inflow/syncs`)
      .send(input({ connectionId: hookConnId, stream: 'payload', trigger: 'webhook', mode: 'incremental' }))
      .expect(201);
    const r = await as('bob').post(`/v1/inflow/syncs/${wh.body.id}/webhook-secret`).expect(201);
    expect(r.body.url).toBe(`${process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003'}/v1/inflow/webhooks/${wh.body.id}`);
    expect(r.body.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hash = (await row(wh.body.id)).webhook_secret_hash as string;
    expect(hash).toMatch(/^\$2[aby]\$10\$/);
    expect(hash).not.toContain(r.body.secret);
    expect(await secretCount(`inflow:%:webhook:${wh.body.id}`)).toBe(1);
    expect(await readSecret(`inflow:${ws}:webhook:${wh.body.id}`)).toBe(r.body.secret);
    // rotation: a new secret, a new hash, still one secret row
    const r2 = await as('bob').post(`/v1/inflow/syncs/${wh.body.id}/webhook-secret`).expect(201);
    expect(r2.body.secret).not.toBe(r.body.secret);
    expect((await row(wh.body.id)).webhook_secret_hash).not.toBe(hash);
    expect(await secretCount(`inflow:%:webhook:${wh.body.id}`)).toBe(1);
    // never in audit or other reads
    const audit = JSON.stringify(await adminSql(`select * from audit_log where target_id = $1`, [wh.body.id]));
    expect(audit).not.toContain(r.body.secret);
    expect(audit).not.toContain(r2.body.secret);
    expect((await adminSql(`select 1 from audit_log where action = 'inflow_sync.webhook_secret_rotated' and target_id = $1`, [wh.body.id])).length).toBe(2);
    const list = JSON.stringify((await as('bob').get(`/v1/tables/${table.id}/inflow/syncs`).expect(200)).body);
    expect(list).not.toContain(r2.body.secret);
    // deleting the sync removes the secret row
    await as('bob').delete(`/v1/inflow/syncs/${wh.body.id}`).expect(204);
    expect(await secretCount(`inflow:%:webhook:${wh.body.id}`)).toBe(0);
  });

  test('webhook-secret on a non-webhook sync → 422 invalid_config', async () => {
    const s = await createSync();
    expect((await as('bob').post(`/v1/inflow/syncs/${s.id}/webhook-secret`)).status).toBe(422);
  });

  test('carol (member) has no access; with view_inflow_runs she reads but still cannot write', async () => {
    const s = await createSync();
    expect((await post(input(), 'carol')).status).toBe(403);
    expect((await as('carol').get(`/v1/tables/${table.id}/inflow/syncs`)).status).toBe(403);
    expect((await as('carol').patch(`/v1/inflow/syncs/${s.id}`).send({ name: 'x' })).status).toBe(403);
    expect((await as('carol').delete(`/v1/inflow/syncs/${s.id}`)).status).toBe(403);
    expect((await as('carol').post(`/v1/inflow/syncs/${s.id}/webhook-secret`)).status).toBe(403);
    await adminSql(`update workspace_roles set permissions = array['view_inflow_runs'] where workspace_id = $1 and key = 'member'`, [ws]);
    await setGrant(ws, table.id, 'member', ['view']);
    try {
      const r = await as('carol').get(`/v1/tables/${table.id}/inflow/syncs`);
      expect(r.status).toBe(200);
      expect((r.body as InflowSync[]).map((x) => x.id)).toContain(s.id);
      const w = await post(input(), 'carol');
      expect(w.status).toBe(403);
      expect(w.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_inflow' } });
    } finally {
      await adminSql(`update workspace_roles set permissions = '{}' where workspace_id = $1 and key = 'member'`, [ws]);
      await adminSql(`delete from table_access where table_id = $1 and role_key = 'member'`, [table.id]);
    }
    expect((await adminSql(`select 1 from audit_log where action = 'denied.inflow_sync.create'`)).length).toBeGreaterThan(0);
  });

  test('[access] reading a table\'s syncs needs view on the table as well as an inflow permission (H-ACC-1)', async () => {
    const s = await createSync();
    const list = () => as('carol').get(`/v1/tables/${table.id}/inflow/syncs`);
    try {
      // an inflow permission without view on the table (a table grant with no actions overrides the module default): the table is not found, not forbidden
      await adminSql(`update workspace_roles set permissions = array['view_inflow_runs'] where workspace_id = $1 and key = 'member'`, [ws]);
      await setGrant(ws, table.id, 'member', []);
      expect((await list()).status).toBe(404);
      // view on the table without an inflow permission: the permission is what is missing
      await adminSql(`update workspace_roles set permissions = '{}' where workspace_id = $1 and key = 'member'`, [ws]);
      await setGrant(ws, table.id, 'member', ['view']);
      const noPerm = await list();
      expect(noPerm.status).toBe(403);
      expect(noPerm.body).toMatchObject({ code: 'missing_permission' });
      // both: allowed (manage_inflow reads too)
      await adminSql(`update workspace_roles set permissions = array['manage_inflow'] where workspace_id = $1 and key = 'member'`, [ws]);
      const ok = await list();
      expect(ok.status).toBe(200);
      expect((ok.body as InflowSync[]).map((x) => x.id)).toContain(s.id);
    } finally {
      await adminSql(`update workspace_roles set permissions = '{}' where workspace_id = $1 and key = 'member'`, [ws]);
      await adminSql(`delete from table_access where table_id = $1 and role_key = 'member'`, [table.id]);
    }
  });

  test('disabling a schedule sync clears next_run_at; re-enabling recomputes it', async () => {
    const s = await createSync({ trigger: 'schedule', scheduleCron: INFLOW_SCHEDULE_PRESETS.hourly });
    expect((await row(s.id)).next_run_at).not.toBeNull();
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ enabled: false }).expect(200);
    expect((await row(s.id)).next_run_at).toBeNull();
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ enabled: true }).expect(200);
    expect((await row(s.id)).next_run_at).not.toBeNull();
  });

  test('changing the cron recomputes next_run_at; switching to manual clears it', async () => {
    const s = await createSync({ trigger: 'schedule', scheduleCron: INFLOW_SCHEDULE_PRESETS.daily });
    const a = (await row(s.id)).next_run_at as Date;
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ scheduleCron: INFLOW_SCHEDULE_PRESETS.every_5_minutes }).expect(200);
    const b = (await row(s.id)).next_run_at as Date;
    expect(b.getTime()).toBeLessThan(a.getTime());
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ trigger: 'manual', scheduleCron: null }).expect(200);
    expect((await row(s.id)).next_run_at).toBeNull();
  });

  test('filters are validated at save: an unsupported JSONLogic operator → 422 invalid_config field filters', async () => {
    const r = await post(input({ filters: { log: 'x' } as never }));
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_config', details: { field: 'filters' } });
    expect((await post(input({ filters: { '==': [{ var: 'a' }, 1] } as never }))).status).toBe(201);
    const s = await createSync();
    expect((await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ filters: { log: 'x' } })).status).toBe(422);
  });

  test('the cron is stored trimmed and single-spaced; non-standard syntax is refused', async () => {
    const s = await createSync({ trigger: 'schedule', scheduleCron: '  */10   * * *  * ' });
    expect(s.scheduleCron).toBe('*/10 * * * *');
    expect((await post(input({ trigger: 'schedule', scheduleCron: '0 0 L * *' }))).body.code).toBe('invalid_config');
  });

  test('PATCH webhook → manual clears the hash and the secret', async () => {
    const wh = (await as('bob').post(`/v1/tables/${table.id}/inflow/syncs`).send(input({ connectionId: hookConnId, stream: 'payload', trigger: 'webhook', mode: 'incremental' })).expect(201)).body as InflowSync;
    await as('bob').post(`/v1/inflow/syncs/${wh.id}/webhook-secret`).expect(201);
    expect((await row(wh.id)).webhook_secret_hash).not.toBeNull();
    const r = await as('bob').patch(`/v1/inflow/syncs/${wh.id}`).send({ trigger: 'manual', mode: 'full' }).expect(200);
    expect(r.body).toMatchObject({ trigger: 'manual', webhookUrl: null });
    expect((await row(wh.id)).webhook_secret_hash).toBeNull();
    expect(await secretCount(`inflow:%:webhook:${wh.id}`)).toBe(0);
  });

  test('an enabled scheduled sync whose next_run_at was never set gets it on any PATCH', async () => {
    const s = await createSync({ trigger: 'schedule', scheduleCron: INFLOW_SCHEDULE_PRESETS.hourly });
    await adminSql('update inflow_syncs set next_run_at = null where id = $1', [s.id]);
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ name: 'touch' }).expect(200);
    expect((await row(s.id)).next_run_at).not.toBeNull();
  });

  test('changing connectionId or cursorField resets the cursor', async () => {
    const c2 = await makeConnection(ws, { connectorKey: 'rest', name: 'ERP2', config: { baseUrl: 'https://two.example.com', auth: 'none' } });
    const s = await createSync({ mode: 'incremental', cursorField: 'updated_at' });
    const setCursor = () => adminSql(`update inflow_syncs set cursor_value = '5' where id = $1`, [s.id]);
    await setCursor();
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ cursorField: 'id' }).expect(200);
    expect((await row(s.id)).cursor_value).toBeNull();
    await setCursor();
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ connectionId: c2.id }).expect(200);
    expect((await row(s.id)).cursor_value).toBeNull();
  });

  test('changing mode, stream or params (or resetCursor) resets cursor_value; other edits keep it', async () => {
    const s = await createSync({ mode: 'incremental', cursorField: 'updated_at' });
    const setCursor = () => adminSql(`update inflow_syncs set cursor_value = '2026-01-01' where id = $1`, [s.id]);
    await setCursor();
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ name: 'renamed' }).expect(200);
    expect((await row(s.id)).cursor_value).toBe('2026-01-01');
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ params: { a: 1 } }).expect(200);
    expect((await row(s.id)).cursor_value).toBeNull();
    await setCursor();
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ resetCursor: true }).expect(200);
    expect((await row(s.id)).cursor_value).toBeNull();
    await setCursor();
    await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ mode: 'full' }).expect(200);
    expect((await row(s.id)).cursor_value).toBeNull();
    const shown = await as('bob').get(`/v1/tables/${table.id}/inflow/syncs`).expect(200);
    expect((shown.body as InflowSync[]).find((x) => x.id === s.id)?.cursorValue).toBeNull();
  });

  test('PATCH with a bad partial merges over the stored sync and is validated as a whole', async () => {
    const s = await createSync({ mode: 'incremental', cursorField: 'updated_at' });
    const r = await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ cursorField: null });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_config');
    expect((await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ nope: 1 })).status).toBe(422);
  });

  test('DELETE removes the sync; an active run → 409 sync_running; unknown id → 404', async () => {
    const s = await createSync();
    const run = (await adminSql(`insert into inflow_runs (workspace_id, sync_id, trigger, status) values ($1, $2, 'manual', 'running') returning id`, [ws, s.id]))[0];
    const busy = await as('bob').delete(`/v1/inflow/syncs/${s.id}`);
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({ code: 'sync_running', details: { runId: run.id } });
    await adminSql(`update inflow_runs set status = 'succeeded' where id = $1`, [run.id]);
    await as('bob').delete(`/v1/inflow/syncs/${s.id}`).expect(204);
    expect(await adminSql('select 1 from inflow_syncs where id = $1', [s.id])).toHaveLength(0);
    expect(await adminSql('select 1 from inflow_runs where sync_id = $1', [s.id])).toHaveLength(0); // history goes with it
    expect((await as('bob').delete(`/v1/inflow/syncs/${s.id}`)).status).toBe(404);
    expect((await as('bob').delete('/v1/inflow/syncs/not-a-uuid')).status).toBe(404);
  });

  test('a connection with syncs cannot be deleted (connection_in_use)', async () => {
    const c = await makeConnection(ws, { connectorKey: 'rest', name: 'Used', config: { baseUrl: 'https://u.example.com', auth: 'none' } });
    await createSync({ connectionId: c.id, mapping: [] });
    const r = await as('bob').delete(`/v1/inflow/connections/${c.id}`);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('connection_in_use');
  });

  describe('transforms', () => {
    const makeFn = async (key: string, outputSchema: object): Promise<{ id: string; versionId: string }> => {
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key }).expect(201)).body as { id: string };
      const d = (await as('alice').post(`/v1/functions/${f.id}/draft`).expect(200)).body as { id: string };
      const obj = { type: 'object', 'x-wb-type': 'object', properties: {}, additionalProperties: false };
      const sv = await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema, code: '(i) => i.value', tests: [] });
      if (sv.status !== 200) throw new Error(JSON.stringify(sv.body));
      await adminSql(`update function_versions set status = 'published', published_at = now() where id = $1`, [d.id]);
      await adminSql(`update functions set published_version_id = $2 where id = $1`, [f.id, d.id]);
      return { id: f.id, versionId: d.id };
    };

    test('a transform is pinned to the published version at save and its output type is checked', async () => {
      const fn = await makeFn('to_text', { type: 'string', 'x-wb-type': 'text' });
      const s = await createSync({ mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: fn.id, versionId: null, bindings: [] } }] });
      expect(s.mapping[0]!.transform).toMatchObject({ functionId: fn.id, versionId: fn.versionId });
      const bad = await makeFn('to_bool', { type: 'boolean', 'x-wb-type': 'boolean' });
      const r = await post(input({ mapping: [{ source: '$.amount', columnId: col.amount!, transform: { functionId: bad.id, versionId: null, bindings: [] } }] }));
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'type_mismatch', details: { boundary: 'inflow.mapping' } });
    });

    test('a client-supplied versionId must be a published version of that function', async () => {
      const fn = await makeFn('pin_ok', { type: 'string', 'x-wb-type': 'text' });
      const other = await makeFn('pin_other', { type: 'string', 'x-wb-type': 'text' });
      const draft = (await adminSql<{ id: string }>(
        `insert into function_versions (workspace_id, function_id, version, status, code, input_schema, output_schema)
         select workspace_id, function_id, 99, 'draft', code, input_schema, output_schema from function_versions where id = $1 returning id`,
        [fn.versionId],
      ))[0]!.id;
      const cases: [string, string][] = [
        ['bogus', '00000000-0000-4000-8000-0000000000aa'],
        ['draft', draft],
        ['another function', other.versionId],
      ];
      for (const [label, versionId] of cases) {
        const r = await post(input({ mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: fn.id, versionId, bindings: [] } }] }));
        expect([label, r.status, r.body.code]).toEqual([label, 422, 'invalid_definition']);
      }
      const ok = await post(input({ mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: fn.id, versionId: fn.versionId, bindings: [] } }] }));
      expect(ok.status).toBe(201);
    });

    test('a stored pin that is no longer published survives an unrelated PATCH; a new pin to it does not', async () => {
      const fn = await makeFn('pin_kept', { type: 'string', 'x-wb-type': 'text' });
      const s = await createSync({ mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: fn.id, versionId: fn.versionId, bindings: [] } }] });
      await adminSql(`update function_versions set status = 'archived' where id = $1`, [fn.versionId]);
      await as('bob').patch(`/v1/inflow/syncs/${s.id}`).send({ name: 'still fine' }).expect(200);
      const r = await post(input({ mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: fn.id, versionId: fn.versionId, bindings: [] } }] }));
      expect(r.status).toBe(422);
    });

    test('a transform whose function has no published version → 422 invalid_definition', async () => {
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'unpub', name: 'unpub' }).expect(201)).body as { id: string };
      const r = await post(input({ mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: f.id, versionId: null, bindings: [] } }] }));
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('invalid_definition');
    });
  });
});
