import { columnKind, type CatalogColumn } from './catalog';
import { INCLUDED } from './table-lists';
import { JSON_PATHS, JSON_PLAIN, PLAIN, plainProblems, uuidColumnProblems } from './user-columns';

const U = '0190a000-0000-7000-8000-000000000001';
const col = (table: string, column: string, type = 'uuid', fk: string | null = null): CatalogColumn => ({ table, column, generated: false, type, fk });

describe('[tenancy] user columns and json paths', () => {
  it('maps row_history.actor_id and keeps row_history.changes as it was (P3)', () => {
    expect(columnKind('public.row_history', 'actor_id')).toBe('user');
    expect(columnKind('public.row_history', 'changes')).toBe('copy');
    const changes = JSON_PLAIN.find((j) => j.table === 'public.row_history' && j.column === 'changes');
    expect(changes?.reason).toBe('history keeps who acted then');
    expect(JSON_PATHS.some((p) => p.table === 'public.row_history')).toBe(false);
  });

  it('lists the person references inside json as table, column and path', () => {
    expect(JSON_PATHS).toContainEqual({ table: 'public.workspace_members', column: 'attributes', path: ['*'] });
    expect(JSON_PATHS).toContainEqual({ table: 'public.workflow_test_samples', column: 'actor', path: ['id'] });
    expect(JSON_PATHS).toContainEqual({ table: 'public.workflow_test_samples', column: 'actor', path: ['attributes', '*'] });
    for (const p of JSON_PATHS) expect(INCLUDED[p.table]).toBeDefined();
  });

  it('keeps user and plain columns apart, and each plain column names the table it points at', () => {
    for (const [table, cols] of Object.entries(PLAIN)) {
      expect(INCLUDED[table]).toBeDefined();
      for (const [c, points] of Object.entries(cols)) {
        expect(points.length).toBeGreaterThan(0);
        expect(INCLUDED[table]!.user ?? []).not.toContain(c);
      }
    }
  });

  describe('uuidColumnProblems', () => {
    it('names an included uuid column that is on no list', () => {
      expect(uuidColumnProblems([col('public.reports', 'reviewer_id')])).toEqual([
        'column public.reports.reviewer_id (uuid) is not a foreign key and is on none of user, plain, generated: add it to table-lists.ts (user) or user-columns.ts (PLAIN, with the table it points at)',
      ]);
    });
    it('names a uuid[] column too', () => {
      expect(uuidColumnProblems([col('public.rules', 'reviewers', 'uuid[]')])[0]).toContain('public.rules.reviewers (uuid[])');
    });
    it('accepts user, plain and generated placements and skips ordinary foreign keys', () => {
      expect(uuidColumnProblems([col('public.reports', 'created_by'), col('public.row_comments', 'row_id'), col('public.rules', 'workflow_id', 'uuid', 'public.workflows')])).toEqual([]);
    });
    it('needs a foreign key to a user table to be a user column', () => {
      expect(uuidColumnProblems([col('public.workspace_members', 'user_id', 'uuid', 'public.profiles')])).toEqual([]);
      expect(uuidColumnProblems([col('public.reports', 'reviewer_id', 'uuid', 'public.profiles')])[0]).toContain('points at public.profiles and is not on user');
    });
    it('does not ask for a table\'s own id', () => {
      expect(uuidColumnProblems([col('public.reports', 'id')])).toEqual([]);
    });
    it('treats a foreign key to a member of the workspace as a person, and any one of several foreign keys counts', () => {
      expect(uuidColumnProblems([col('public.reports', 'approved_by', 'uuid', 'public.workspace_members')])[0]).toContain('points at public.workspace_members and is not on user');
      expect(uuidColumnProblems([col('public.reports', 'approved_by', 'uuid', 'public.data_tables,public.profiles')])[0]).toContain('points at public.profiles');
    });
    it('refuses a foreign key to a table that is not exported unless the column is dropped', () => {
      expect(uuidColumnProblems([col('public.reports', 'key_id', 'uuid', 'public.api_keys')])[0]).toContain('public.api_keys, which is not exported');
      expect(uuidColumnProblems([col('public.connectors', 'secret_id', 'uuid', 'private.secrets')])).toEqual([]);
    });
    it('flags a PLAIN entry for a column the catalog does not have, or that is also user or dropped', () => {
      expect(plainProblems([col('public.audit_log', 'actor_id')])).toEqual(['column public.audit_log.trace_id is on PLAIN but not in the catalog']);
      expect(plainProblems([col('public.audit_log', 'actor_id'), col('public.audit_log', 'trace_id')])).toEqual([]);
    });
    it('ignores columns of tables that are not included', () => {
      expect(uuidColumnProblems([col('identity.sessions', 'user_id')])).toEqual([]);
    });
  });
});
