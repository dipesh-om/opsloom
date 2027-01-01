// Task 14: every AccessModule endpoint's 2xx body against its frozen DTO schema (02-interfaces.md §5 access.ts).
import {
  ColumnAccessSchema,
  ExplainResultSchema,
  ModuleAccessGrantSchema,
  MyAccessDTOSchema,
  StateLocksResultSchema,
  TableAccessDTOSchema,
  TableAccessGrantSchema,
  type TableMeta,
  TransitionAccessSchema,
  WorkflowAccessDTOSchema,
  WorkflowAccessSchema,
} from '@wb/types';
import type { Test as SuperTestTest } from 'supertest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { makeAccessTable } from '../support/access-tables';
import { dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';

interface ContractCase {
  name: string;
  call: () => SuperTestTest;
  schema: { parse: (v: unknown) => unknown };
}

describe('[access] access endpoint contracts', () => {
  let t: TestApp;
  let table: TableMeta;
  let wf: WorkflowFixture;

  beforeAll(async () => {
    t = await createTestApp();
    const ws = (await makeWorkspace('alice')).id;
    table = await makeAccessTable(ws, 'contract_orders', { note: 'text' });
    // Draft, not published: `PUT /v1/transitions/:id/access` answers `workflow_locked` on a published version
    // (access_workflows.int-spec.ts), so the contract case below needs an editable (draft) transition.
    wf = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['member'] }] });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const CASES: ContractCase[] = [
    { name: 'GET /v1/tables/:id/my-access', call: () => as('alice').get(`/v1/tables/${table.table.id}/my-access`), schema: MyAccessDTOSchema },
    { name: 'GET /v1/tables/:id/access', call: () => as('alice').get(`/v1/tables/${table.table.id}/access`), schema: TableAccessDTOSchema },
    {
      name: 'PUT /v1/tables/:id/access/:roleKey',
      call: () => as('alice').put(`/v1/tables/${table.table.id}/access/member`).send({ actions: ['view'], scopes: {} }),
      schema: TableAccessGrantSchema,
    },
    {
      name: 'PUT /v1/tables/:id/column-access',
      call: () =>
        as('alice')
          .put(`/v1/tables/${table.table.id}/column-access`)
          .send([{ columnId: table.columnsByKey.get('note')!.id, roleKey: 'member', level: 'read' }]),
      schema: z.array(ColumnAccessSchema),
    },
    { name: 'GET /v1/modules/:id/access', call: () => as('alice').get(`/v1/modules/${table.table.moduleId}/access`), schema: z.array(ModuleAccessGrantSchema) },
    {
      name: 'PUT /v1/modules/:id/access/:roleKey',
      call: () => as('alice').put(`/v1/modules/${table.table.moduleId}/access/member`).send({ actions: ['view'], scopes: {} }),
      schema: ModuleAccessGrantSchema,
    },
    { name: 'GET /v1/workflows/:id/access', call: () => as('alice').get(`/v1/workflows/${wf.id}/access`), schema: WorkflowAccessDTOSchema },
    {
      name: 'PUT /v1/workflows/:id/access/:roleKey',
      call: () =>
        as('alice')
          .put(`/v1/workflows/${wf.id}/access/member`)
          .send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false }),
      schema: WorkflowAccessSchema,
    },
    {
      name: 'PUT /v1/transitions/:id/access',
      call: () =>
        as('alice')
          .put(`/v1/transitions/${wf.transitions.approve}/access`)
          .send({ allowedRoles: ['member'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] }),
      schema: TransitionAccessSchema,
    },
    { name: 'PUT /v1/workflows/:id/state-locks', call: () => as('alice').put(`/v1/workflows/${wf.id}/state-locks`).send([]), schema: StateLocksResultSchema },
    {
      name: 'POST /v1/tables/:id/explain',
      call: () => as('alice').post(`/v1/tables/${table.table.id}/explain`).send({ as: { roleKey: 'member' } }),
      schema: ExplainResultSchema,
    },
  ];

  test.each(CASES)('$name matches its schema', async ({ call, schema }) => {
    const r = await call();
    expect(r.status).toBeGreaterThanOrEqual(200);
    expect(r.status).toBeLessThan(300);
    expect(() => schema.parse(r.body)).not.toThrow();
  });
});
