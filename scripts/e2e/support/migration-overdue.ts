// Fixture for the "Overdue at migration" queue (MIG1-T5). Everything goes through the platform API: a fresh workspace (alice
// owns it), a member holding a custom role with `migration_overdue_manage`, a plain member, a table, two workflows with a state
// timer, and held runs adopted through the migration API (owner-opened window, migration:write key, rows batch, runs batch with
// overduePolicy 'hold' and a state entered long enough ago that its timer is already due). No SQL.
import type { CreateInvitationResultDTO, ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO, WorkspaceDTO } from '@wb/types';
import { apiAs, platformUrl, uniqueKey, type SeedUser } from './api.ts';
import { emailFor } from './tenant.ts';

export const MANAGER_ROLE = 'overdue_mgr';

/**
 * Joining a fresh workspace gives a user a second workspace, so the sign-in picker shows for them from then on and the specs that
 * rely on "one workspace skips the picker" (platform/shell.e2e.ts: carol) end on `/` instead of the shell. The fixture's members must
 * be seed users that no spec signs in to through the browser (they are only used over the API, which names its workspace);
 * support/migration-overdue.test.ts keeps it so.
 */
export const DEFAULT_MANAGER: SeedUser = 'hari';
export const DEFAULT_PLAIN: SeedUser = 'kiran';

export type OverdueFixture = {
  slug: string;
  id: string;
  tableId: string;
  tableName: string;
  /** Workflow ids and display names, `a` holds two held runs, `b` one. */
  workflows: { a: { id: string; name: string }; b: { id: string; name: string } };
  /** The held runs by label. */
  runs: Record<'a1' | 'a2' | 'b1', { runId: string; rowId: string }>;
  /** Holds the custom role; a plain member; the owner. */
  manager: SeedUser;
  plain: SeedUser;
};

const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();

async function keyed<T>(workspace: string, key: string, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${platformUrl()}/v1/workspaces/${workspace}/migration/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`migration ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** Creates the workspace and the held runs. Held runs entered their state 3 hours ago; the state's timer is 60 minutes, so each is overdue since about 2 hours ago. */
export async function makeOverdueFixture(opts: { manager?: SeedUser; plain?: SeedUser } = {}): Promise<OverdueFixture> {
  const manager = opts.manager ?? DEFAULT_MANAGER;
  const plain = opts.plain ?? DEFAULT_PLAIN;
  const alice = await apiAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `E2E overdue ${uniqueKey('w', 24)}` });
  await alice.put(`/v1/workspaces/${ws.slug}/roles/${MANAGER_ROLE}`, { name: 'Overdue manager', description: null, permissions: ['migration_overdue_manage'] });
  for (const [user, roleKeys] of [[manager, [MANAGER_ROLE]], [plain, []]] as const) {
    const [inv] = await alice.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor(user)], role: 'member', roleKeys, attributes: {} });
    await (await apiAs(user)).post(`/v1/invitations/${inv!.link.split('/').pop()!}/accept`);
  }

  const mod = await alice.post<ModuleDTO>(`/v1/workspaces/${ws.slug}/modules`, { key: 'cases', name: 'Cases' });
  const tableName = 'Intake cases';
  const created = await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: 'intake', name: tableName });
  await alice.post(`/v1/tables/${created.id}/columns`, { key: 'name', label: 'Name', type: 'text' });
  const table = await alice.get<TableDTO>(`/v1/tables/${created.id}`);
  await alice.patch(`/v1/tables/${created.id}`, { titleColumnId: table.columns.find((c) => c.key === 'name')!.id });

  // two workflows on the table, each: draft -> review -> done, with a 60 minute timer on `review`
  const workflow = async (label: string): Promise<{ id: string; name: string }> => {
    const name = `${label} ${uniqueKey('n').slice(-5)}`;
    const binding = await alice.post<TableWorkflowDTO>(`/v1/tables/${created.id}/workflows`, {
      workflowKey: uniqueKey('e2e_wf'), workflowName: name, statusColumn: { key: uniqueKey('e2e_st'), label }, startPolicy: 'manual', restartPolicy: 'never',
    });
    const wf = await alice.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
    const v = wf.versions.find((x) => x.status === 'draft')!.id;
    const graph = await alice.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
    const start = graph.states.find((s) => s.kind === 'initial')!;
    const done = graph.states.find((s) => s.kind === 'final')!;
    await alice.post(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal' });
    await alice.post(`/v1/workflow-versions/${v}/transitions`, { key: 'send', name: 'Send', fromStateKey: start.key, toStateKey: 'review' });
    await alice.post(`/v1/workflow-versions/${v}/transitions`, { key: 'wrap_up', name: 'Wrap up', fromStateKey: 'review', toStateKey: done.key });
    await alice.post(`/v1/workflow-versions/${v}/timers`, { stateKey: 'review', key: 'nudge', afterMinutes: 60, businessHours: false, action: 'notify', transitionKey: null, roles: [] });
    await alice.post(`/v1/workflow-versions/${v}/validate`);
    await alice.post(`/v1/workflow-versions/${v}/publish`);
    return { id: binding.workflowId, name };
  };
  const a = await workflow('Triage');
  const b = await workflow('Escalation');

  // the migration seam: the owner opens a window, a migration:write key imports the rows, then adopts the runs
  await alice.post(`/v1/workspaces/${ws.slug}/migration/window`, { hours: 2 });
  const { key } = await alice.post<{ key: string }>(`/v1/workspaces/${ws.slug}/api-keys`, { name: 'import', scopes: ['migration:write'] });
  const batch = async (kind: 'rows' | 'runs') => (await keyed<{ id: string }>(ws.id, key, 'batches', { key: uniqueKey('b'), kind, tableId: created.id, source: 'legacy-a' })).id;
  const rowsBatch = await batch('rows');
  const ids = { a1: crypto.randomUUID(), a2: crypto.randomUUID(), b1: crypto.randomUUID() };
  await keyed(ws.id, key, `batches/${rowsBatch}/rows`, { rows: (Object.entries(ids)).map(([k, id]) => ({ id, values: { name: `Case ${k.toUpperCase()}` } })) });
  const runsBatch = await batch('runs');
  const item = (workflowId: string, rowId: string, enteredHoursAgo: number) => ({ workflowId, rowId, stateKey: 'review', startedAt: hoursAgo(48), stateEnteredAt: hoursAgo(enteredHoursAgo), overduePolicy: 'hold' });
  await keyed(ws.id, key, `batches/${runsBatch}/runs`, { items: [item(a.id, ids.a1, 5), item(a.id, ids.a2, 3), item(b.id, ids.b1, 4)] });

  // the queue lists runs oldest first; read their ids back through the API under test
  const page = await alice.get<{ items: { runId: string; rowId: string }[] }>(`/v1/workspaces/${ws.slug}/migration/overdue`);
  const run = (rowId: string) => ({ runId: page.items.find((i) => i.rowId === rowId)!.runId, rowId });
  for (const id of [rowsBatch, runsBatch]) await keyed(ws.id, key, `batches/${id}/close`, {});
  await alice.del(`/v1/workspaces/${ws.slug}/migration/window`); // nothing else needs the window
  return { slug: ws.slug, id: ws.id, tableId: created.id, tableName, workflows: { a, b }, runs: { a1: run(ids.a1), a2: run(ids.a2), b1: run(ids.b1) }, manager, plain };
}
