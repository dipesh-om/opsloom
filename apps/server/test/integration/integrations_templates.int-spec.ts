import { NotificationTemplateDetailSchema, TemplateRenderResultSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const SMS = { key: 'otp_code', channel: 'sms', name: 'OTP code', body: 'Hi {{ name }}, your code is {{code}}' };
const EMAIL = { key: 'welcome', channel: 'email', name: 'Welcome', subject: 'Welcome {{name}}', body: 'Hello {{name}}' };

describe('[integrations] notification templates (CE-I1)', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  beforeAll(async () => {
    t = await createTestApp();
    // bob is a plain member (no manage_integrations); dave belongs to a different workspace
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    other = (await makeWorkspace('dave')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const base = (w = ws) => `/v1/workspaces/${w}/notification-templates`;
  const create = async (body: Record<string, unknown>) => (await as('alice').post(base()).send(body).expect(201)).body;
  const audit = (action: string, targetId: string) => adminSql(`select data from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3`, [ws, action, targetId]);

  test('create opens draft v1 with the variables extracted; audited; members can read', async () => {
    const d = NotificationTemplateDetailSchema.parse(await create(SMS));
    expect(d).toMatchObject({ key: 'otp_code', channel: 'sms', locale: 'en', draftVersionNo: 1, publishedVersionNo: null });
    expect(d.versions).toHaveLength(1);
    expect(d.versions[0]).toMatchObject({ versionNo: 1, status: 'draft', variables: ['name', 'code'] });
    expect(await audit('notification_template.created', d.id)).toHaveLength(1);
    expect((await as('bob').get(base()).expect(200)).body.map((x: { id: string }) => x.id)).toContain(d.id);
    expect((await as('bob').get(`${base()}/${d.id}`).expect(200)).body.id).toBe(d.id);
  });

  test('a duplicate (key, channel, locale) is 409; another locale or channel is fine', async () => {
    await create({ ...SMS, key: 'dup_one' });
    await as('alice').post(base()).send({ ...SMS, key: 'dup_one' }).expect(409);
    await create({ ...SMS, key: 'dup_one', locale: 'hi' });
    await create({ ...SMS, key: 'dup_one', channel: 'whatsapp' });
  });

  test('publish → v1 published; a new draft is v2; publishing it retires v1; one draft, one published', async () => {
    const d = await create({ ...SMS, key: 'flow_one' });
    await as('alice').post(`${base()}/${d.id}/publish`).expect(201);
    const after1 = (await as('alice').get(`${base()}/${d.id}`)).body;
    expect(after1).toMatchObject({ publishedVersionNo: 1, draftVersionNo: null });
    const s = await as('alice').put(`${base()}/${d.id}/draft`).send({ body: 'v2 {{name}}', note: 'shorter' }).expect(200);
    expect(s.body).toMatchObject({ publishedVersionNo: 1, draftVersionNo: 2 });
    // a second save edits the same draft
    const s2 = await as('alice').put(`${base()}/${d.id}/draft`).send({ body: 'v2 again {{name}}' }).expect(200);
    expect(s2.body.versions.filter((v: { status: string }) => v.status === 'draft')).toHaveLength(1);
    expect(s2.body.draftVersionNo).toBe(2);
    await as('alice').post(`${base()}/${d.id}/publish`).expect(201);
    const fin = (await as('alice').get(`${base()}/${d.id}`)).body;
    expect(fin).toMatchObject({ publishedVersionNo: 2, draftVersionNo: null });
    expect(fin.versions.map((v: { versionNo: number; status: string }) => `${v.versionNo}:${v.status}`)).toEqual(['2:published', '1:retired']);
    expect(await audit('notification_template.published', d.id)).toHaveLength(2);
    // nothing left to publish
    await as('alice').post(`${base()}/${d.id}/publish`).expect(409);
  });

  test('a published or retired version is frozen by the database', async () => {
    const d = await create({ ...SMS, key: 'frozen_one' });
    await as('alice').post(`${base()}/${d.id}/publish`).expect(201);
    await expect(adminSql(`update public.notification_template_versions set body = 'tampered' where template_id = $1`, [d.id])).rejects.toThrow(/not_draft/);
    await expect(adminSql(`update public.notification_template_versions set status = 'draft', published_at = null where template_id = $1`, [d.id])).rejects.toThrow(/not_draft/);
    // the one allowed move: published → retired, nothing else changing
    await adminSql(`update public.notification_template_versions set status = 'retired' where template_id = $1`, [d.id]);
    await expect(adminSql(`update public.notification_template_versions set status = 'published' where template_id = $1`, [d.id])).rejects.toThrow(/not_draft/);
  });

  test('writes need manage_integrations; members get 403 and nothing changes', async () => {
    const d = await create({ ...SMS, key: 'perm_one' });
    await as('bob').post(base()).send({ ...SMS, key: 'perm_two' }).expect(403);
    await as('bob').put(`${base()}/${d.id}/draft`).send({ body: 'x' }).expect(403);
    await as('bob').post(`${base()}/${d.id}/publish`).expect(403);
    await as('bob').delete(`${base()}/${d.id}`).expect(403);
    expect((await as('alice').get(`${base()}/${d.id}`)).body.versions).toHaveLength(1);
  });

  test('another workspace sees nothing: 404 on every route, and the list is empty', async () => {
    const d = await create({ ...SMS, key: 'wall_one' });
    expect((await as('dave').get(base(other)).expect(200)).body).toEqual([]);
    await as('dave').get(`${base(other)}/${d.id}`).expect(404);
    await as('dave').put(`${base(other)}/${d.id}/draft`).send({ body: 'x' }).expect(404);
    await as('dave').post(`${base(other)}/${d.id}/publish`).expect(404);
    await as('dave').post(`${base(other)}/${d.id}/render`).send({ variables: {} }).expect(404);
    await as('dave').delete(`${base(other)}/${d.id}`).expect(404);
    // not a member of the template's workspace at all
    await as('dave').get(`${base()}/${d.id}`).expect(404);
  });

  test('placeholders: only {{name}}; anything else is 422 at save and nothing is stored', async () => {
    for (const body of ['{{Name}}', '{{ a b }}', '{{}}', '{{ x', '{{#if x}}', '{{{x}}}', '{{a.b}}'])
      await as('alice').post(base()).send({ ...SMS, key: 'bad_ph', body }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'bad_ph', body: 'ok', subject: '{{ oops' }).expect(422);
    expect((await as('alice').get(base())).body.some((x: { key: string }) => x.key === 'bad_ph')).toBe(false);
    const d = await create({ ...SMS, key: 'bad_ph_two' });
    await as('alice').put(`${base()}/${d.id}/draft`).send({ body: 'bad {{x y}}' }).expect(422);
    // an email needs a subject; the key, channel and body bounds are validated too
    await as('alice').post(base()).send({ ...EMAIL, key: 'no_subj', subject: undefined }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'Bad-Key' }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'bad_chan', channel: 'fax' }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'empty_body', body: '' }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'huge_body', body: 'x'.repeat(65537) }).expect(422);
  });

  test('render: the published version by default; draft and old versions need manage_integrations; nothing is stored', async () => {
    const d = await create({ ...SMS, key: 'render_one' });
    // nothing published yet
    await as('alice').post(`${base()}/${d.id}/render`).send({ variables: { name: 'A', code: 1 } }).expect(409);
    await as('alice').post(`${base()}/${d.id}/publish`).expect(201);
    await as('alice').put(`${base()}/${d.id}/draft`).send({ body: 'DRAFT {{name}}' }).expect(200);
    const r = await as('bob').post(`${base()}/${d.id}/render`).send({ variables: { name: 'Asha', code: 4821 } }).expect(200);
    expect(TemplateRenderResultSchema.parse(r.body)).toMatchObject({ templateId: d.id, versionNo: 1, subject: null, body: 'Hi Asha, your code is 4821' });
    // members cannot read unpublished wording
    await as('bob').post(`${base()}/${d.id}/render`).send({ variables: { name: 'A' }, versionNo: 2 }).expect(404);
    const dr = await as('alice').post(`${base()}/${d.id}/render`).send({ variables: { name: 'A' }, versionNo: 2 }).expect(200);
    expect(dr.body.body).toBe('DRAFT A');
    await as('alice').post(`${base()}/${d.id}/render`).send({ variables: {}, versionNo: 9 }).expect(404);
    expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action like 'notification_template.render%'`, [ws])).length).toBe(0);
  });

  test('render: a missing variable is 422 naming it; a CRLF in a subject value and an oversize body are refused', async () => {
    const d = await create(EMAIL);
    await as('alice').post(`${base()}/${d.id}/publish`).expect(201);
    const miss = await as('alice').post(`${base()}/${d.id}/render`).send({ variables: {} }).expect(422);
    expect(JSON.stringify(miss.body)).toContain('name');
    await as('alice').post(`${base()}/${d.id}/render`).send({ variables: { name: 'a\r\nBcc: x@y.z' } }).expect(422);
    const ok = await as('alice').post(`${base()}/${d.id}/render`).send({ variables: { name: 'Asha' } }).expect(200);
    expect(ok.body).toMatchObject({ subject: 'Welcome Asha', body: 'Hello Asha' });
    const s = await create({ ...SMS, key: 'cap_sms', body: '{{code}}' });
    await as('alice').post(`${base()}/${s.id}/publish`).expect(201);
    await as('alice').post(`${base()}/${s.id}/render`).send({ variables: { code: 'x'.repeat(1601) } }).expect(422);
    await as('alice').post(`${base()}/${s.id}/render`).send({ variables: { code: 'x'.repeat(1600) } }).expect(200);
  });

  test('delete: a never-published template goes with its draft (audited); one that was published is refused', async () => {
    const d = await create({ ...SMS, key: 'del_one' });
    await as('alice').delete(`${base()}/${d.id}`).expect(204);
    await as('alice').get(`${base()}/${d.id}`).expect(404);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.notification_template_versions where template_id = $1`, [d.id]))[0]!.n).toBe(0);
    expect(await audit('notification_template.deleted', d.id)).toHaveLength(1);
    await as('alice').delete(`${base()}/${d.id}`).expect(404);
    const p = await create({ ...SMS, key: 'del_two' });
    await as('alice').post(`${base()}/${p.id}/publish`).expect(201);
    await as('alice').delete(`${base()}/${p.id}`).expect(409);
    expect((await as('alice').get(`${base()}/${p.id}`).expect(200)).body.publishedVersionNo).toBe(1);
  });

  test('GET detail: a member sees the published version only; a manager sees draft and retired wording too', async () => {
    const d = await create({ ...SMS, key: 'vis_one', body: 'OLD-V1 {{name}}' });
    await as('alice').post(`${base()}/${d.id}/publish`).expect(201);
    await as('alice').put(`${base()}/${d.id}/draft`).send({ body: 'LIVE-V2 {{name}}', note: 'live note' }).expect(200);
    await as('alice').post(`${base()}/${d.id}/publish`).expect(201);
    await as('alice').put(`${base()}/${d.id}/draft`).send({ body: 'NEXT-DRAFT {{name}}' }).expect(200);
    const m = await as('bob').get(`${base()}/${d.id}`).expect(200);
    expect(m.body.versions.map((v: { versionNo: number; status: string }) => `${v.versionNo}:${v.status}`)).toEqual(['2:published']);
    expect(m.body.draftVersionNo).toBeNull();
    expect(JSON.stringify(m.body)).not.toMatch(/NEXT-DRAFT|OLD-V1/);
    const full = await as('alice').get(`${base()}/${d.id}`).expect(200);
    expect(full.body.versions.map((v: { status: string }) => v.status)).toEqual(['draft', 'published', 'retired']);
    // the write routes' replies are shaped the same way for a manager only (members cannot call them)
    expect(JSON.stringify((await as('bob').get(base()).expect(200)).body)).not.toMatch(/NEXT-DRAFT|OLD-V1/);
  });

  test('channel rules: no subject on sms/whatsapp, a static body within the channel cap, locale case folded', async () => {
    await as('alice').post(base()).send({ ...SMS, key: 'sms_subj', subject: 'Hi' }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'wa_subj', channel: 'whatsapp', subject: 'Hi' }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'sms_long', body: 'x'.repeat(1601) }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'wa_long', channel: 'whatsapp', body: 'x'.repeat(4097) }).expect(422);
    await as('alice').post(base()).send({ ...SMS, key: 'sms_ok', body: 'x'.repeat(1600) }).expect(201);
    await as('alice').post(base()).send({ ...EMAIL, key: 'em_long', body: 'x'.repeat(65536) }).expect(201);
    const d = await create({ ...SMS, key: 'loc_one', locale: 'en-US' });
    expect(d.locale).toBe('en-us');
    await as('alice').post(base()).send({ ...SMS, key: 'loc_one', locale: 'en-us' }).expect(409);
    await as('alice').put(`${base()}/${d.id}/draft`).send({ body: 'x'.repeat(1601) }).expect(422);
  });

  test('render caps: an oversized value or an expansion past the channel cap is 422, found before the string is built', async () => {
    const big = await create({ ...SMS, key: 'big_vals', body: '{{a}}{{a}}{{a}}' });
    await as('alice').post(`${base()}/${big.id}/publish`).expect(201);
    await as('bob').post(`${base()}/${big.id}/render`).send({ variables: { a: 'x'.repeat(65537) } }).expect(422);
    await as('bob').post(`${base()}/${big.id}/render`).send({ variables: { a: 'x'.repeat(600) } }).expect(422);
    await as('bob').post(`${base()}/${big.id}/render`).send({ variables: { a: 'x'.repeat(500) } }).expect(200);
    const sub = await create({ ...EMAIL, key: 'big_subj', subject: 'S {{name}}' });
    await as('alice').post(`${base()}/${sub.id}/publish`).expect(201);
    await as('bob').post(`${base()}/${sub.id}/render`).send({ variables: { name: 'x'.repeat(999) } }).expect(422);
  });

  test('the database refuses a version attached to a template of another workspace (the wall itself is in db/tests/notification_templates.test.sql)', async () => {
    const d = await create({ ...SMS, key: 'fk_one' });
    await expect(adminSql(`insert into public.notification_template_versions (workspace_id, template_id, version_no, body) values ($1, $2, 99, 'x')`, [other, d.id])).rejects.toThrow();
  });
});
