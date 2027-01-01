import {
  ActivityItemSchema,
  AssigneeDTOSchema,
  AttachmentDTOSchema,
  CommentDTOSchema,
  ErrorEnvelopeSchema,
  NotificationDTOSchema,
  PageSchema,
  type RowDTO,
  SignedUploadDTOSchema,
  uuidv7,
} from '@wb/types';
import { z } from 'zod';
import { StorageService } from '../../src/common/storage/storage.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, type HttpMethod } from '../support/http';
import { ensureBucket, uploadWithToken } from '../support/storage';
import { SEED, type SeedUser } from '../support/tokens';

// Track P Task 9: every CollabModule endpoint of 02-interfaces.md §3 answers with the status and DTO its @Contract declares
// (201 / 200 / 204, no body on 204), and every refusal is an ErrorEnvelope. Tag `[collab]`. The cross-tenant half of the
// task is in isolation.int-spec.ts; row-id reuse across tables is in collab_rows.int-spec.ts.

/** The 15 collaboration routes, in OpenAPI notation. Each must be exercised below (the last test compares). */
const ROUTES = [
  'post /v1/tables/{id}/rows/{rowId}/comments',
  'get /v1/tables/{id}/rows/{rowId}/comments',
  'patch /v1/comments/{id}',
  'delete /v1/comments/{id}',
  'post /v1/tables/{id}/rows/{rowId}/attachments/upload-url',
  'post /v1/tables/{id}/rows/{rowId}/attachments',
  'get /v1/attachments/{id}/download-url',
  'delete /v1/attachments/{id}',
  'put /v1/tables/{id}/rows/{rowId}/assignees',
  'put /v1/tables/{id}/rows/{rowId}/follow',
  'delete /v1/tables/{id}/rows/{rowId}/follow',
  'get /v1/tables/{id}/rows/{rowId}/activity',
  'get /v1/workspaces/{ws}/notifications',
  'post /v1/notifications/read',
  'delete /v1/notifications/{id}',
];
/**
 * Paths that belong to CollabModule, so a route added later without a contract case here fails the last test: anything under a
 * row's comments/attachments/assignees/follow/activity (any sub-path), the comment/attachment/notification resources
 * (any sub-path), and the workspace notification inbox (any sub-path). Row routes proper (`/rows/{rowId}` itself, `/rows/{rowId}/archive`) do not match.
 */
const COLLAB_PATH = /\/rows\/\{rowId\}\/(comments|attachments|assignees|follow|activity)(\/|$)|^\/v1\/(comments|attachments|notifications)(\/|$)|^\/v1\/workspaces\/\{[^}/]+\}\/notifications(\/|$)/;

/** Routes whose success path was exercised: recorded by `ok()` only for the expected status AND a parsed response schema. */
const covered2xx = new Set<string>();
const errs: { name: string; status: number; body: unknown }[] = [];

describe('[collab] collaboration endpoint contracts', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let rowId: string;
  const base = () => `/v1/tables/${tableId}/rows/${rowId}`;

  /** One request; `template` is the OpenAPI spelling of the route, recorded as covered. */
  async function call(user: SeedUser, method: HttpMethod, template: string, path: string, body?: unknown) {
    const r = await as(user)[method](path).send((body ?? {}) as object);
    if (r.status >= 400) errs.push({ name: `${method} ${path}`, status: r.status, body: r.body });
    return r;
  }
  /**
   * Marks `template` covered only when this call answered `status` and `parse` accepted its body (204: empty text). Every
   * happy-path check goes through here, so deleting one makes the last test's coverage comparison fail.
   */
  function ok<T>(method: HttpMethod, template: string, r: { status: number; text: string; body: unknown }, status: number, parse?: (body: unknown) => T): T | undefined {
    expect(r.status).toBe(status);
    let parsed: T | undefined;
    if (parse) parsed = parse(r.body);
    else expect(r.text).toBe('');
    covered2xx.add(`${method} ${template}`);
    return parsed;
  }
  const noBody = (method: HttpMethod, template: string, r: { status: number; text: string; body: unknown }) => ok(method, template, r, 204);
  const Page = <T extends z.ZodTypeAny>(item: T) => PageSchema(item).strict();

  beforeAll(async () => {
    await ensureBucket('table-files', 26_214_400);
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    tableId = (await makeTable(ws, 'alice', 'contract_collab', [colReq('text', { key: 'title' })], { memberActions: ['view', 'comment', 'edit'] })).id;
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { title: 'R' } });
    expect(row.status).toBe(201);
    rowId = (row.body as RowDTO).id;
  });

  afterAll(async () => {
    // Attachment objects this file uploaded live at `<ws>/<table>/<row>/<file>`; removePrefix goes one folder level below the
    // prefix it is given, so pass the table folder (`<ws>/` alone would miss the row folders' files). Leave none behind.
    if (ws && tableId) await t?.app.get(StorageService).removePrefix('table-files', `${ws}/${tableId}/`);
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('comments: POST 201, GET list, PATCH 200 match CommentDTO; DELETE is 204 with no body', async () => {
    const T = '/v1/tables/{id}/rows/{rowId}/comments';
    const created = await call('alice', 'post', T, `${base()}/comments`, { kind: 'comment', title: 'T', body: 'hello @carol', mentions: [SEED.users.carol] });
    const c = ok('post', T, created, 201, (b) => CommentDTOSchema.strict().parse(b))!;
    expect(c).toMatchObject({ tableId, rowId, authorId: SEED.users.alice, kind: 'comment', mentions: [SEED.users.carol], deleted: false, editedAt: null });

    const note = await call('alice', 'post', T, `${base()}/comments`, { kind: 'note', body: 'private', mentions: [] });
    expect(ok('post', T, note, 201, (b) => CommentDTOSchema.strict().parse(b))!.kind).toBe('note');

    const list = await call('alice', 'get', T, `${base()}/comments`);
    const listed = ok('get', T, list, 200, (b) => z.array(CommentDTOSchema.strict()).parse(b))!;
    expect(listed.map((x) => x.id)).toEqual(expect.arrayContaining([c.id]));
    const onlyNotes = await call('alice', 'get', T, `${base()}/comments?kind=note`);
    const notes = ok('get', T, onlyNotes, 200, (b) => z.array(CommentDTOSchema.strict()).parse(b))!;
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every((x) => x.kind === 'note')).toBe(true);

    const patched = await call('alice', 'patch', '/v1/comments/{id}', `/v1/comments/${c.id}`, { body: 'edited' });
    const p = ok('patch', '/v1/comments/{id}', patched, 200, (b) => CommentDTOSchema.strict().parse(b))!;
    expect(p).toMatchObject({ id: c.id, body: 'edited' });
    expect(p.editedAt).not.toBeNull();

    noBody('delete', '/v1/comments/{id}', await call('alice', 'delete', '/v1/comments/{id}', `/v1/comments/${c.id}`));
    noBody('delete', '/v1/comments/{id}', await call('alice', 'delete', '/v1/comments/{id}', `/v1/comments/${(note.body as { id: string }).id}`));
  });

  test('follow and unfollow answer 204 with no body', async () => {
    const F = '/v1/tables/{id}/rows/{rowId}/follow';
    noBody('put', F, await call('carol', 'put', F, `${base()}/follow`));
    noBody('put', F, await call('carol', 'put', F, `${base()}/follow`)); // idempotent
    noBody('delete', F, await call('carol', 'delete', F, `${base()}/follow`));
    noBody('delete', F, await call('carol', 'delete', F, `${base()}/follow`)); // idempotent
  });

  test('PUT assignees matches AssigneeDTO[]; GET activity matches Page<ActivityItem>', async () => {
    const A = '/v1/tables/{id}/rows/{rowId}/assignees';
    const V = '/v1/tables/{id}/rows/{rowId}/activity';
    // self-contained: this test creates the comment its feed assertion expects
    const cm = await as('alice').post(`${base()}/comments`).send({ kind: 'comment', body: 'for the feed', mentions: [] });
    expect(cm.status).toBe(201);
    const put = await call('alice', 'put', A, `${base()}/assignees`, { userIds: [SEED.users.carol] });
    const list = ok('put', A, put, 200, (b) => z.array(AssigneeDTOSchema.strict()).parse(b))!;
    expect(list).toEqual([expect.objectContaining({ userId: SEED.users.carol, statusColumnId: null, assignedBy: SEED.users.alice })]);
    const cleared = await call('alice', 'put', A, `${base()}/assignees`, { userIds: [] });
    expect(ok('put', A, cleared, 200, (b) => z.array(AssigneeDTOSchema.strict()).parse(b))).toEqual([]);

    const feed = await call('alice', 'get', V, `${base()}/activity`);
    const page = ok('get', V, feed, 200, (b) => Page(ActivityItemSchema.strict()).parse(b))!;
    expect(page.items.map((i) => i.kind)).toEqual(expect.arrayContaining(['created', 'assignment', 'comment']));
    const filtered = await call('alice', 'get', V, `${base()}/activity?kinds=comment&limit=1`);
    const fp = ok('get', V, filtered, 200, (b) => Page(ActivityItemSchema.strict()).parse(b))!;
    expect(fp.items.length).toBeGreaterThan(0);
    expect(fp.items.length).toBeLessThanOrEqual(1);
    expect(fp.items.every((i) => i.kind === 'comment')).toBe(true);
  });

  test('attachments: upload-url 201 SignedUploadDTO, register 201 AttachmentDTO, download-url 200, DELETE 204', async () => {
    const U = '/v1/tables/{id}/rows/{rowId}/attachments/upload-url';
    const R = '/v1/tables/{id}/rows/{rowId}/attachments';
    const up = await call('alice', 'post', U, `${base()}/attachments/upload-url`, { name: 'quote.pdf', size: 12, mime: 'application/pdf' });
    const signed = ok('post', U, up, 201, (b) => SignedUploadDTOSchema.strict().parse(b))!;
    expect(signed.path.startsWith(`${ws}/${tableId}/${rowId}/`)).toBe(true);
    await uploadWithToken(signed, '%PDF-1.4 test', 'application/pdf');

    const reg = await call('alice', 'post', R, `${base()}/attachments`, { path: signed.path, name: 'quote.pdf', size: 12, mime: 'application/pdf' });
    const a = ok('post', R, reg, 201, (b) => AttachmentDTOSchema.strict().parse(b))!;
    expect(a).toMatchObject({ path: signed.path, name: 'quote.pdf', uploadedBy: SEED.users.alice });

    const dl = await call('carol', 'get', '/v1/attachments/{id}/download-url', `/v1/attachments/${a.id}/download-url`);
    const link = ok('get', '/v1/attachments/{id}/download-url', dl, 200, (b) => z.object({ url: z.string().url(), expiresAt: z.string() }).strict().parse(b))!;
    expect(Number.isNaN(Date.parse(link.expiresAt))).toBe(false);

    noBody('delete', '/v1/attachments/{id}', await call('alice', 'delete', '/v1/attachments/{id}', `/v1/attachments/${a.id}`));
    expect((await as('alice').get(`/v1/attachments/${a.id}/download-url`)).status).toBe(404);
  });

  test('notifications: GET matches Page<NotificationDTO>; POST read and DELETE answer 204 with no body', async () => {
    const N = '/v1/workspaces/{ws}/notifications';
    const mention = await as('alice').post(`${base()}/comments`).send({ kind: 'comment', body: 'ping', mentions: [SEED.users.carol] });
    expect(mention.status).toBe(201);
    const inbox = await call('carol', 'get', N, `/v1/workspaces/${ws}/notifications`);
    const page = ok('get', N, inbox, 200, (b) => Page(NotificationDTOSchema.strict()).parse(b))!;
    const mine = page.items.find((n) => n.kind === 'mention' && n.rowId === rowId);
    expect(mine).toMatchObject({ tableId, readAt: null });

    noBody('post', '/v1/notifications/read', await call('carol', 'post', '/v1/notifications/read', '/v1/notifications/read', { ids: [mine!.id] }));
    const after = Page(NotificationDTOSchema.strict()).parse((await as('carol').get(`/v1/workspaces/${ws}/notifications`)).body);
    expect(after.items.find((n) => n.id === mine!.id)!.readAt).not.toBeNull();
    noBody('post', '/v1/notifications/read', await call('carol', 'post', '/v1/notifications/read', '/v1/notifications/read', { all: true }));

    noBody('delete', '/v1/notifications/{id}', await call('carol', 'delete', '/v1/notifications/{id}', `/v1/notifications/${mine!.id}`));
    expect((await adminSql(`select 1 from public.notifications where id = $1`, [mine!.id])).length).toBe(0);
  });

  test('every collab route returns the ErrorEnvelope shape on a 4xx', async () => {
    const ghost = uuidv7();
    const cases: { user: SeedUser; method: HttpMethod; template: string; path: string; body?: unknown; status: number; code: string }[] = [
      { user: 'alice', method: 'post', template: '/v1/tables/{id}/rows/{rowId}/comments', path: `${base()}/comments`, body: { kind: 'comment', body: '', mentions: [] }, status: 422, code: 'empty_body' },
      { user: 'alice', method: 'get', template: '/v1/tables/{id}/rows/{rowId}/comments', path: `/v1/tables/${tableId}/rows/${ghost}/comments`, status: 404, code: 'not_found' },
      { user: 'alice', method: 'patch', template: '/v1/comments/{id}', path: `/v1/comments/${ghost}`, body: { body: 'x' }, status: 404, code: 'not_found' },
      { user: 'alice', method: 'delete', template: '/v1/comments/{id}', path: `/v1/comments/${ghost}`, status: 404, code: 'not_found' },
      { user: 'alice', method: 'post', template: '/v1/tables/{id}/rows/{rowId}/attachments/upload-url', path: `${base()}/attachments/upload-url`, body: { name: '', size: 1, mime: 'application/pdf' }, status: 422, code: 'validation_failed' },
      { user: 'alice', method: 'post', template: '/v1/tables/{id}/rows/{rowId}/attachments', path: `${base()}/attachments`, body: { path: `${ws}/${tableId}/${ghost}/x-a.pdf`, name: 'a.pdf', size: 1, mime: 'application/pdf' }, status: 422, code: 'bad_path' },
      { user: 'alice', method: 'get', template: '/v1/attachments/{id}/download-url', path: `/v1/attachments/${ghost}/download-url`, status: 404, code: 'not_found' },
      { user: 'alice', method: 'delete', template: '/v1/attachments/{id}', path: `/v1/attachments/${ghost}`, status: 404, code: 'not_found' },
      { user: 'alice', method: 'put', template: '/v1/tables/{id}/rows/{rowId}/assignees', path: `${base()}/assignees`, body: { userIds: [SEED.users.zed] }, status: 422, code: 'not_active_member' },
      { user: 'alice', method: 'put', template: '/v1/tables/{id}/rows/{rowId}/follow', path: `/v1/tables/${tableId}/rows/${ghost}/follow`, status: 404, code: 'not_found' },
      { user: 'alice', method: 'delete', template: '/v1/tables/{id}/rows/{rowId}/follow', path: `/v1/tables/${tableId}/rows/${ghost}/follow`, status: 404, code: 'not_found' },
      { user: 'alice', method: 'get', template: '/v1/tables/{id}/rows/{rowId}/activity', path: `/v1/tables/${tableId}/rows/${ghost}/activity`, status: 404, code: 'not_found' },
      { user: 'alice', method: 'get', template: '/v1/workspaces/{ws}/notifications', path: `/v1/workspaces/${ws}/notifications?limit=0`, status: 422, code: 'validation_failed' },
      { user: 'alice', method: 'post', template: '/v1/notifications/read', path: '/v1/notifications/read', body: { ids: 'x' }, status: 422, code: 'validation_failed' },
      { user: 'alice', method: 'delete', template: '/v1/notifications/{id}', path: `/v1/notifications/${ghost}`, status: 404, code: 'not_found' },
      // cross-tenant: zed holds valid credentials, but Globex is not the tenant of this table
      { user: 'zed', method: 'get', template: '/v1/tables/{id}/rows/{rowId}/activity', path: `${base()}/activity`, status: 404, code: 'not_found' },
    ];
    for (const c of cases) {
      const r = await call(c.user, c.method, c.template, c.path, c.body);
      expect([c.method, c.path, r.status]).toEqual([c.method, c.path, c.status]);
      expect(ErrorEnvelopeSchema.parse(r.body).code).toBe(c.code);
    }
  });

  test('a NUL byte in a comment body or title is a 422 validation_failed, not a 500', async () => {
    const bodyNul = await call('alice', 'post', '/v1/tables/{id}/rows/{rowId}/comments', `${base()}/comments`, { kind: 'comment', body: 'a\u0000b', mentions: [] });
    const titleNul = await call('alice', 'post', '/v1/tables/{id}/rows/{rowId}/comments', `${base()}/comments`, { kind: 'note', title: 't\u0000', body: 'ok', mentions: [] });
    const ok = await as('alice').post(`${base()}/comments`).send({ kind: 'comment', body: 'fine', mentions: [] });
    const editNul = await call('alice', 'patch', '/v1/comments/{id}', `/v1/comments/${ok.body.id}`, { body: 'x\u0000' });
    for (const r of [bodyNul, titleNul, editNul]) {
      expect([r.status, ErrorEnvelopeSchema.parse(r.body).code]).toEqual([422, 'validation_failed']);
    }
    expect(CommentDTOSchema.parse((await as('alice').get(`${base()}/comments`)).body[0]).body).not.toContain('\u0000');
  });

  test('every collab route in the OpenAPI document has a case in this file', async () => {
    const doc = (await t.http.get('/v1/openapi.json')).body as { paths: Record<string, Record<string, unknown>> };
    const documented = Object.entries(doc.paths)
      .filter(([path]) => COLLAB_PATH.test(path))
      .flatMap(([path, ops]) => Object.keys(ops).filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m)).map((m) => `${m} ${path}`))
      .sort();
    expect(documented).toEqual([...ROUTES].sort());
    // every route has a happy-path check that saw its expected status and a schema-valid body (the 4xx calls above do not count)
    expect([...covered2xx].sort()).toEqual([...ROUTES].sort());
    // every error any case above produced (including expected 4xx from the calls) is an envelope
    for (const e of errs) expect(() => ErrorEnvelopeSchema.parse(e.body)).not.toThrow();
  });
});
