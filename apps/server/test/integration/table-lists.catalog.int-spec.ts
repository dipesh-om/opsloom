import { CATALOG_SQL, TRIGGERS_SQL, UNSENT_CHECK_SQL, catalogProblems, unsentStatuses, type CatalogColumn, type CatalogTrigger } from '../../src/cli/workspace-move/catalog';
import { INCLUDED } from '../../src/cli/workspace-move/table-lists';
import { connectorColumnProblems, secretColumnProblems } from '../../src/cli/workspace-move/scrub';
import { plainProblems, uuidColumnProblems } from '../../src/cli/workspace-move/user-columns';
import { adminSql, closeAdminSql } from '../support/db';

// (WXI-L1) The workspace move's table lists against the real catalog after the migrations: a new table or column that is on no list fails here,
// with its name and the file to edit.
describe('[tenancy] workspace move table lists cover the database', () => {
  let columns: CatalogColumn[] = [];
  let triggers: CatalogTrigger[] = [];
  beforeAll(async () => {
    columns = await adminSql<CatalogColumn>(CATALOG_SQL);
    triggers = await adminSql<CatalogTrigger>(TRIGGERS_SQL);
  });
  afterAll(async () => closeAdminSql());

  it('reads the catalog', () => {
    expect(columns.length).toBeGreaterThan(1000);
  });
  it('places every table and every named column', () => {
    expect(catalogProblems(columns, triggers)).toEqual([]);
  });
  it('places every uuid and uuid[] column of an included table (user, plain with its table, or generated)', () => {
    expect(uuidColumnProblems(columns)).toEqual([]);
    expect(plainProblems(columns)).toEqual([]);
  });
  it('names every trigger of an included table in triggers.ts', () => {
    expect(triggers.length).toBeGreaterThan(100);
    expect(catalogProblems(columns, triggers).filter((p) => p.startsWith('trigger '))).toEqual([]);
  });
  it('fails for a new trigger on an included table (the message names it)', () => {
    const p = catalogProblems(columns, [...triggers, { table: 'public.reports', name: 'audit_everything' }]);
    expect(p).toEqual(["trigger public.reports.audit_everything is on an included table and is not in triggers.ts: add it with the import's handling"]);
  });
  it('skips exactly the statuses the delivery check ties `message` to (no hand copy that can drift)', async () => {
    const def = String((await adminSql<{ def: string }>(UNSENT_CHECK_SQL))[0]?.def);
    expect(unsentStatuses(def).sort()).toEqual([...INCLUDED['public.notification_deliveries']!.skipRows!.in].sort());
  });
  it('drops, scrubs or excludes every column named like a secret', () => {
    expect(secretColumnProblems(columns)).toEqual([]);
  });
  it('places every column of the connector tables (a new one fails until it is dropped, scrubbed or allow-listed)', () => {
    expect(connectorColumnProblems(columns)).toEqual([]);
  });
  it('fails for a new column on a connector table, whatever it is called', () => {
    const p = connectorColumnProblems([...columns, { table: 'public.vendor_connectors', column: 'client_nonce', generated: false, type: 'text', fk: null }]);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('public.vendor_connectors.client_nonce');
  });
  it('fails for a new secret-looking column (the message names it)', () => {
    const p = secretColumnProblems([...columns, { table: 'public.reports', column: 'access_token', generated: false, type: 'text', fk: null }]);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('public.reports.access_token');
  });
  it('fails for a new uuid column that is on no list (the message names it)', () => {
    const p = uuidColumnProblems([...columns, { table: 'public.reports', column: 'reviewer_id', generated: false, type: 'uuid', fk: null }]);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('public.reports.reviewer_id');
  });
  it('fails for a foreign key to profiles that is not on user', () => {
    const p = uuidColumnProblems([{ table: 'public.reports', column: 'reviewer_id', generated: false, type: 'uuid', fk: 'public.profiles' }]);
    expect(p).toEqual(['column public.reports.reviewer_id points at public.profiles and is not on user']);
  });
  it('reads no table outside the platform schemas but names a table in a new one', () => {
    expect(columns.some((c) => /^(auth|data_|extensions|wb_migrations|wb_stack|pg_|information_schema)/.test(c.table))).toBe(false);
    const p = catalogProblems([...columns, { table: 'analytics.events', column: 'id', generated: false, type: 'uuid', fk: null }]);
    expect(p).toEqual(['table analytics.events is on no list: add it to table-lists.ts']);
  });
  it('fails for a table with a workspace_id that is on no list (the message names it)', () => {
    const p = catalogProblems([...columns, { table: 'public.scratch_new_table', column: 'workspace_id', generated: false }]);
    expect(p).toEqual(['table public.scratch_new_table has a workspace_id column and is on no list: add it to table-lists.ts (INCLUDED, or EXCLUDED with a class)']);
  });
});
