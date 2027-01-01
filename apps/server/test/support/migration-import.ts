import { uuidv7 } from '@wb/types';
import { as, http } from './http';

// Shared helpers of the migration import specs: a workspace, the owner's window and migration key, and a batch of one kind.
// Copied from migration_bulk_rows.int-spec.ts (where they are local to the file; that spec is not touched).

export const SOURCE = 'legacy-synth';

let ws = '';
let key = '';

/** Pick the workspace the helpers work on. */
export function useWorkspace(workspaceId: string): void {
  ws = workspaceId;
}
export const base = (): string => `/v1/workspaces/${ws}/migration`;
export const bearer = (): { authorization: string } => ({ authorization: `Bearer ${key}` });
export const migrationKey = (): string => key;

/** The owner `alice` opens the window and mints the migration key. */
export async function openImport(): Promise<void> {
  expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  expect(k.status).toBe(201);
  key = (k.body as { key: string }).key;
}

/** Opens a batch with the migration key; the table is required for every kind but `ledger` and `members`. */
export async function openBatch(kind: 'rows' | 'runs' | 'history' | 'ledger' | 'members', tableId?: string): Promise<string> {
  const b = await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind, ...(tableId ? { tableId } : {}), source: SOURCE });
  expect(b.status).toBe(201);
  return (b.body as { id: string }).id;
}
