import type { CatalogColumn } from './catalog';
import { MoveError } from './errors';
import { loadOrder } from './load-shared';

const col = (table: string, column: string, fkNow: string | null): CatalogColumn => ({ table, column, generated: false, fk: fkNow, fk_now: fkNow });

describe('[tenancy] the load order of the shared tables', () => {
  it('puts a parent before its children and ties by name', () => {
    const cols = [col('public.b', 'a_id', 'public.a'), col('public.c', 'b_id', 'public.b'), col('public.d', 'x', null)];
    expect(loadOrder(['public.c', 'public.d', 'public.b', 'public.a'], cols)).toEqual(['public.a', 'public.b', 'public.c', 'public.d']);
  });
  it('does not let an initially deferred key order the load (two tables that point at each other load in name order)', () => {
    const cols: CatalogColumn[] = [
      { table: 'public.workflows', column: 'published_version_id', generated: false, fk: 'public.workflow_versions', fk_now: null },
      col('public.workflow_versions', 'workflow_id', 'public.workflows'),
    ];
    expect(loadOrder(['public.workflow_versions', 'public.workflows'], cols)).toEqual(['public.workflows', 'public.workflow_versions']);
  });
  it('refuses a cycle of immediate keys and names the tables, not a value', () => {
    const cols = [col('public.a', 'b_id', 'public.b'), col('public.b', 'a_id', 'public.a')];
    try {
      loadOrder(['public.a', 'public.b'], cols);
      throw new Error('not refused');
    } catch (e) {
      expect(e).toBeInstanceOf(MoveError);
      expect((e as MoveError).code).toBe('fk_cycle');
      expect((e as MoveError).message).toContain('public.a');
    }
  });
  it('ignores a self reference and a key to a table that is not loaded', () => {
    expect(loadOrder(['public.a'], [col('public.a', 'parent_id', 'public.a'), col('public.a', 'x_id', 'public.other')])).toEqual(['public.a']);
  });
});
