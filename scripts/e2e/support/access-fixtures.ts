import type { ColumnDTO, CreateInvitationResultDTO, ModuleDTO, TableDTO, WorkspaceDTO } from '@wb/types';
import { apiAs, uniqueKey } from './api.ts';
import { USER_ID } from './every-type-table.ts';
import { emailFor } from './tenant';

// Access specs build their own workspace: the seeded roles and attributes of the old demo world are not the core workspace's, so a
// generic role such as `clerk` never relies on them. There is no workspace delete or archive endpoint, so these workspaces stay (recognisable by the 'E2E access ' name prefix; see cleanup.ts).

export interface AccessWorkspace {
  slug: string;
  id: string;
  tableId: string;
  moduleId: string;
  /** The table's columns by key. */
  columns: Record<string, ColumnDTO>;
  /** Seed row ids by `name`. */
  rows: Record<string, string>;
  roleKey: string;
  /** The member who holds `roleKey` (and is otherwise a plain `member`). */
  memberUser: 'dave';
}

/**
 * alice creates a workspace (she owns it), `dave` joins as a member holding the custom role `roleKey`, and a table
 * `items` (title `name`, `amount`, `notes`, `city`) with two rows is granted to that role: view + edit, `notes` hidden,
 * `amount` read, `name` and `city` edit (and `notes` hidden for the base `member` role, whose default grant would
 * otherwise show it).
 */
export async function makeAccessWorkspace(): Promise<AccessWorkspace> {
  const alice = await apiAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `E2E access ${uniqueKey('w', 24)}` });
  const roleKey = 'clerk';
  await alice.put(`/v1/workspaces/${ws.slug}/roles/${roleKey}`, { name: 'Clerk', description: null, permissions: [] });
  // dave joins through the invitation endpoints: alice invites dave's sign-in email as a member holding `clerk`, dave
  // (signed in over the API) accepts the token from the invite link.
  const [invited] = await alice.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${ws.slug}/invitations`, {
    emails: [emailFor('dave')],
    role: 'member',
    roleKeys: [roleKey],
    attributes: {},
  });
  const token = invited!.link.split('/').pop()!;
  await (await apiAs('dave')).post(`/v1/invitations/${token}/accept`);
  await alice.patch(`/v1/workspaces/${ws.slug}/members/${USER_ID.dave}`, { roleKeys: [roleKey] }); // idempotent: makes the role certain

  const mod = await alice.post<ModuleDTO>(`/v1/workspaces/${ws.slug}/modules`, { key: 'ops', name: 'Ops' });
  const created = await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: 'items', name: 'Items' });
  for (const c of [
    { key: 'name', label: 'Name', type: 'text' },
    { key: 'amount', label: 'Amount', type: 'number' },
    { key: 'notes', label: 'Notes', type: 'long_text' },
    { key: 'city', label: 'City', type: 'text' },
  ] as const) await alice.post(`/v1/tables/${created.id}/columns`, c);
  const table = await alice.get<TableDTO>(`/v1/tables/${created.id}`);
  await alice.patch(`/v1/tables/${created.id}`, { titleColumnId: table.columns.find((c) => c.key === 'name')!.id });
  const columns = Object.fromEntries(table.columns.map((c) => [c.key, c]));

  const rows: Record<string, string> = {};
  for (const [name, values] of [['apple', { amount: 10, notes: 'red fruit', city: 'Pune' }], ['grape', { amount: 20, notes: 'purple', city: 'Delhi' }]] as const) {
    rows[name] = (await alice.post<{ id: string }>(`/v1/tables/${created.id}/rows`, { values: { name, ...values } })).id;
  }

  await alice.put(`/v1/tables/${created.id}/access/${roleKey}`, { actions: ['view', 'edit'], scopes: {} });
  await alice.put(`/v1/tables/${created.id}/column-access`, [
    { columnId: columns.notes!.id, roleKey, level: 'hidden' },
    { columnId: columns.amount!.id, roleKey, level: 'read' },
    { columnId: columns.name!.id, roleKey, level: 'edit' },
    { columnId: columns.city!.id, roleKey, level: 'edit' },
    // the module's default `member` grant (view, comment) also applies to dave and the most permissive level wins
    { columnId: columns.notes!.id, roleKey: 'member', level: 'hidden' },
  ]);
  return { slug: ws.slug, id: ws.id, tableId: created.id, moduleId: mod.id, columns, rows, roleKey, memberUser: 'dave' };
}
