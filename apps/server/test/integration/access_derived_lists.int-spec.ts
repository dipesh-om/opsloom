// CE-A5: derived actor lists. `actor.reports.<key>` is the actor's active direct reports, `actor.team.<key>` the transitive closure.
import type { RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { derivedLimits } from '../../src/modules/access/scope/derived';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[access] derived actor lists', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const { alice, carol, dave, erin, frank } = SEED.users;

  /** dave manages carol, carol manages erin, erin manages frank; one ticket per person (by `sdm`). */
  async function setup(chain = true) {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member', erin: 'member', frank: 'member' });
    const putAttr = (key: string, body: object) => as('alice').put(`/v1/workspaces/${ws.id}/attributes/${key}`).send({ label: key, position: 0, ...body });
    expect((await putAttr('reports_to', { type: 'member', options: null })).status).toBe(200);
    const patch = (user: string, attributes: Record<string, unknown>) => as('alice').patch(`/v1/workspaces/${ws.id}/members/${user}`).send({ attributes });
    if (chain) {
      expect((await patch(carol, { reports_to: dave })).status).toBe(200);
      expect((await patch(erin, { reports_to: carol })).status).toBe(200);
      expect((await patch(frank, { reports_to: erin })).status).toBe(200);
    }
    const tickets = await makeTable(ws.id, 'alice', 'tickets', [colReq('text', { key: 'title' }), colReq('member', { key: 'sdm' })], { memberActions: null });
    const rowOf: Record<string, string> = {};
    for (const [name, id] of Object.entries({ alice, carol, dave, erin, frank })) {
      rowOf[name] = (await as('alice').post(`/v1/tables/${tickets.id}/rows`).send({ values: { title: name, sdm: id } })).body.id as string;
    }
    const grant = (scope: object) => as('alice').put(`/v1/tables/${tickets.id}/access/member`).send({ actions: ['view'], scopes: { view: scope } });
    const seen = async (who: 'dave' | 'carol' | 'erin') =>
      ((await as(who).get(`/v1/tables/${tickets.id}/rows`)).body.rows as (RowDTO & { values: { title: string } })[]).map((r) => r.values.title).sort();
    return { ws, tickets, patch, grant, seen, putAttr, rowOf };
  }

  const team = { in: [{ var: 'row.sdm' }, { var: 'actor.team.reports_to' }] };
  const reports = { in: [{ var: 'row.sdm' }, { var: 'actor.reports.reports_to' }] };

  test('actor.team reaches the whole chain below, actor.reports only the direct reports; neither includes the actor', async () => {
    const { grant, seen } = await setup();
    expect((await grant(team)).status).toBe(200);
    expect(await seen('dave')).toEqual(['carol', 'erin', 'frank']);
    expect(await seen('carol')).toEqual(['erin', 'frank']);
    expect((await grant(reports)).status).toBe(200);
    expect(await seen('dave')).toEqual(['carol']);
    expect(await seen('erin')).toEqual(['frank']);
  });

  test('[security] a suspended member in the chain cuts off everyone below; the actor is excluded even through a cycle', async () => {
    const { ws, patch, grant, seen } = await setup();
    await grant(team);
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/members/${carol}/status`).send({ status: 'suspended' })).status).toBe(200);
    expect(await seen('dave')).toEqual([]);
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/members/${carol}/status`).send({ status: 'active' })).status).toBe(200);
    expect((await patch(dave, { reports_to: frank })).status).toBe(200); // dave → frank → erin → carol → dave
    expect(await seen('dave')).toEqual(['carol', 'erin', 'frank']); // never his own ticket
  });

  test('[security] a derived list can only grant: negation, comparison and an unknown or non-member attribute are refused at save', async () => {
    const { grant, putAttr } = await setup();
    for (const bad of [{ '!': [team] }, { '!!': [team] }, { '==': [team, false] }, { and: [{ '!': [reports] }, true] }]) {
      expect((await grant(bad)).body.code).toBe('scope_not_compilable');
    }
    expect((await grant({ in: [{ var: 'row.sdm' }, { var: 'actor.team.nope' }] })).body.code).toBe('unknown_attribute');
    expect((await putAttr('region', { type: 'select', options: [{ value: 'n', label: 'N' }] })).status).toBe(200);
    expect((await grant({ in: [{ var: 'row.sdm' }, { var: 'actor.team.region' }] })).body.code).toBe('scope_not_compilable');
    expect((await grant({ or: [team, { '==': [{ var: 'row.title' }, 'x'] }] })).status).toBe(200);
  });

  test('the attribute cannot be deleted or re-typed while a scope reads its list', async () => {
    const { ws, grant, putAttr } = await setup();
    await grant(team);
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/reports_to`)).body.code).toBe('attribute_in_use');
    expect((await putAttr('reports_to', { type: 'text', options: null })).body.code).toBe('attribute_in_use');
  });

  test('[security] lists are per workspace: reports_to set only in workspace B grants nothing in workspace A', async () => {
    const a = await setup(false);
    const b = await setup(true);
    await a.grant(team);
    await b.grant(team);
    expect(await a.seen('dave')).toEqual([]);
    expect(await b.seen('dave')).toEqual(['carol', 'erin', 'frank']);
  });

  test('removing a member breaks the chain below them (their reports lose the manager)', async () => {
    const { ws, grant, seen } = await setup();
    await grant(team);
    expect(await seen('dave')).toEqual(['carol', 'erin', 'frank']);
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/members/${carol}`)).status).toBeLessThan(300);
    expect(await seen('dave')).toEqual([]);
  });

  test('row.assignees as the needle: a row is visible when any assignee is in the list', async () => {
    const { ws, tickets, grant, seen, rowOf } = await setup();
    await grant({ in: [{ var: 'row.assignees' }, { var: 'actor.team.reports_to' }] });
    expect(await seen('dave')).toEqual([]);
    await adminSql(`insert into public.row_assignees (workspace_id, table_id, row_id, status_column_id, user_id) values ($1, $2, $3, null, $4), ($1, $2, $3, null, $5)`, [
      ws.id,
      tickets.id,
      rowOf.alice,
      alice,
      frank,
    ]);
    expect(await seen('dave')).toEqual(['alice']);
    expect(await seen('erin')).toEqual(['alice']); // frank is erin's report too
    expect(await seen('carol')).toEqual(['alice']);
  });

  test('[security] a cap cuts the list nearest first and explain says so; the default caps cut nothing here', async () => {
    const { tickets, grant, seen } = await setup();
    await grant(team);
    const explain = async () =>
      ((await as('alice').post(`/v1/tables/${tickets.id}/explain`).send({ as: { userId: dave } })).body.reasons as { key: string; because: string }[]).filter((r) => r.key === 'derived_lists');
    expect(await explain()).toEqual([]);
    const saved = { ...derivedLimits };
    try {
      derivedLimits.maxDepth = 2;
      expect(await seen('dave')).toEqual(['carol', 'erin']);
      expect((await explain()).map((r) => r.because)).toEqual(['actor.team.reports_to is cut short at its depth cap']);
      derivedLimits.maxDepth = 10;
      derivedLimits.maxIds = 2;
      expect(await seen('dave')).toEqual(['carol', 'erin']);
      expect((await explain()).map((r) => r.because)).toEqual(['actor.team.reports_to is cut short at its id cap']);
    } finally {
      Object.assign(derivedLimits, saved);
    }
  });

  test('"view as" a member sees what that member sees (their team, not the viewer\'s)', async () => {
    const { tickets, grant } = await setup();
    await grant(team);
    const asDave = await as('alice').post(`/v1/tables/${tickets.id}/explain`).send({ as: { userId: dave } });
    expect(asDave.status).toBe(200);
    expect(asDave.body.access.actions).toContain('view');
    const asRole = await as('alice').post(`/v1/tables/${tickets.id}/explain`).send({ as: { roleKey: 'member' } });
    expect(asRole.status).toBe(200); // a role has no user: its lists are empty, never an error
  });

  test('stored ids are lowercase uuids, so the textual join in the resolver matches', async () => {
    const { ws, patch } = await setup(false);
    await patch(carol, { reports_to: dave.toUpperCase() });
    const r = await adminSql<{ v: string }>(`select attributes ->> 'reports_to' as v from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws.id, carol]);
    expect(r[0].v).toBe(dave);
  });
});
