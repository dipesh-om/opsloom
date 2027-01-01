import { randomUUID } from 'node:crypto';
import {
  AcceptInvitationResultDTOSchema,
  AttributeDefinitionDTOSchema,
  AuditEntryDTOSchema,
  CreateInvitationResultDTOSchema,
  InvitationDTOSchema,
  InvitationPreviewDTOSchema,
  JoinableWorkspaceDTOSchema,
  MeDTOSchema,
  MemberDTOSchema,
  PageSchema,
  PermissionInfoDTOSchema,
  ProfileDTOSchema,
  RoleDTOSchema,
  WorkspaceDTOSchema,
  WorkspaceQuotasDTOSchema,
  WorkspaceSummaryDTOSchema,
} from '@wb/types';
import type { Test as SuperTestTest } from 'supertest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeWorkspace, trackWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { SEED } from '../support/tokens';

describe('[tenancy] workspace read contracts', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t?.close());

  test('GET /v1/workspaces matches WorkspaceSummaryDTO[]', async () => {
    const r = await as('alice').get('/v1/workspaces');
    expect(r.status).toBe(200);
    expect(() => z.array(WorkspaceSummaryDTOSchema).parse(r.body)).not.toThrow();
  });

  test('GET /me matches MeDTO', async () => {
    const r = await as('carol').get('/v1/workspaces/acme/me');
    expect(r.status).toBe(200);
    expect(() => MeDTOSchema.parse(r.body)).not.toThrow();
  });

  test('GET /v1/workspaces/:ws matches WorkspaceDTO', async () => {
    const r = await as('alice').get('/v1/workspaces/acme');
    expect(r.status).toBe(200);
    expect(() => WorkspaceDTOSchema.parse(r.body)).not.toThrow();
  });
});

interface ContractCase {
  name: string;
  call: () => SuperTestTest | Promise<Awaited<SuperTestTest>>;
  schema: { parse: (v: unknown) => unknown };
}

/**
 * Task 14: every remaining WorkspaceModule endpoint's 2xx body against its frozen DTO schema (02-interfaces.md §5).
 * Cases run in order (Jest runs a `test.each` table sequentially within a file) because several share state: the
 * invitation created by one case is resent/revoked by the next, and ownership is transferred only at the end.
 */
describe('[tenancy] workspace write and member endpoint contracts', () => {
  let t: TestApp;
  let ws: string;
  let invitationId: string;
  let daveInviteToken: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const CASES: ContractCase[] = [
    {
      name: 'POST /v1/workspaces',
      call: async () => {
        const r = await as('bob').post('/v1/workspaces').send({ name: `Contract ${randomUUID().slice(0, 8)}` });
        if (r.body?.id) await trackWorkspace(r.body.id as string);
        return r;
      },
      schema: WorkspaceDTOSchema,
    },
    { name: 'PATCH /v1/workspaces/:ws', call: () => as('alice').patch(`/v1/workspaces/${ws}`).send({ name: 'Contract WS' }), schema: WorkspaceDTOSchema },
    { name: 'GET /v1/workspaces/:ws/members', call: () => as('alice').get(`/v1/workspaces/${ws}/members`), schema: z.array(MemberDTOSchema) },
    {
      name: 'PATCH /v1/workspaces/:ws/members/:userId',
      call: () => as('alice').patch(`/v1/workspaces/${ws}/members/${SEED.users.carol}`).send({ attributes: {} }),
      schema: MemberDTOSchema,
    },
    {
      name: 'POST /v1/workspaces/:ws/members/:userId/status',
      call: () => as('alice').post(`/v1/workspaces/${ws}/members/${SEED.users.carol}/status`).send({ status: 'active' }),
      schema: MemberDTOSchema,
    },
    { name: 'GET /v1/workspaces/joinable', call: () => as('dave').get('/v1/workspaces/joinable'), schema: z.array(JoinableWorkspaceDTOSchema) },
    { name: 'GET /v1/workspaces/:ws/invitations', call: () => as('alice').get(`/v1/workspaces/${ws}/invitations`), schema: z.array(InvitationDTOSchema) },
    {
      name: 'POST /v1/workspaces/:ws/invitations',
      call: () =>
        as('alice')
          .post(`/v1/workspaces/${ws}/invitations`)
          .send({ emails: [`contract.${randomUUID().slice(0, 8)}@example.com`], role: 'member', roleKeys: [], attributes: {} }),
      schema: z.array(CreateInvitationResultDTOSchema),
    },
    { name: 'POST /v1/workspaces/:ws/invitations/:id/resend', call: () => as('alice').post(`/v1/workspaces/${ws}/invitations/${invitationId}/resend`), schema: CreateInvitationResultDTOSchema },
    { name: 'POST /v1/workspaces/:ws/invitations/:id/revoke', call: () => as('alice').post(`/v1/workspaces/${ws}/invitations/${invitationId}/revoke`), schema: InvitationDTOSchema },
    { name: 'GET /v1/workspaces/:ws/roles', call: () => as('alice').get(`/v1/workspaces/${ws}/roles`), schema: z.array(RoleDTOSchema) },
    {
      name: 'PUT /v1/workspaces/:ws/roles/:key',
      call: () => as('alice').put(`/v1/workspaces/${ws}/roles/contract_role`).send({ name: 'Contract role', permissions: [] }),
      schema: RoleDTOSchema,
    },
    { name: 'GET /v1/permissions', call: () => as('alice').get('/v1/permissions'), schema: z.array(PermissionInfoDTOSchema) },
    { name: 'GET /v1/workspaces/:ws/attributes', call: () => as('alice').get(`/v1/workspaces/${ws}/attributes`), schema: z.array(AttributeDefinitionDTOSchema) },
    {
      name: 'PUT /v1/workspaces/:ws/attributes/:key',
      call: () => as('alice').put(`/v1/workspaces/${ws}/attributes/region`).send({ label: 'Region', type: 'text', options: null, position: 0 }),
      schema: AttributeDefinitionDTOSchema,
    },
    { name: 'GET /v1/workspaces/:ws/audit', call: () => as('alice').get(`/v1/workspaces/${ws}/audit`), schema: PageSchema(AuditEntryDTOSchema) },
    { name: 'GET /v1/workspaces/:ws/quotas', call: () => as('alice').get(`/v1/workspaces/${ws}/quotas`), schema: WorkspaceQuotasDTOSchema },
    { name: 'GET /v1/profile', call: () => as('alice').get('/v1/profile'), schema: ProfileDTOSchema },
    { name: 'PATCH /v1/profile', call: () => as('alice').patch('/v1/profile').send({ fullName: 'Alice Chen' }), schema: ProfileDTOSchema },
    {
      // Public preview: needs a fresh pending invitation (the ones above are already resent/revoked by this point).
      name: 'GET /v1/invitations/:token',
      call: async () => {
        const inv = await as('alice').post(`/v1/workspaces/${ws}/invitations`).send({ emails: ['dave@example.com'], role: 'member', roleKeys: [], attributes: {} });
        daveInviteToken = (inv.body[0].link as string).split('/').pop() as string;
        return http().get(`/v1/invitations/${daveInviteToken}`);
      },
      schema: InvitationPreviewDTOSchema,
    },
    {
      name: 'POST /v1/invitations/:token/accept',
      call: () => as('dave').post(`/v1/invitations/${daveInviteToken}/accept`),
      schema: AcceptInvitationResultDTOSchema,
    },
    {
      name: 'POST /v1/workspaces/:ws/transfer-ownership',
      call: () => as('alice').post(`/v1/workspaces/${ws}/transfer-ownership`).send({ userId: SEED.users.carol }),
      schema: WorkspaceDTOSchema,
    },
  ];

  test.each(CASES)('$name matches its schema', async ({ call, schema }) => {
    const r = await call();
    expect(r.status).toBeGreaterThanOrEqual(200);
    expect(r.status).toBeLessThan(300);
    if (Array.isArray(r.body) && r.body[0]?.invitation?.id) invitationId = r.body[0].invitation.id as string;
    expect(() => schema.parse(r.body)).not.toThrow();
  });
});
