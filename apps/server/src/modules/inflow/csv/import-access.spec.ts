import type { ResolvedAccess } from '@wb/types';
import { importRefusal } from './import-access';

const access = (over: Partial<ResolvedAccess> = {}): ResolvedAccess => ({
  tableId: 't', actions: ['view', 'create', 'edit'], columns: { amount: 'edit', note: 'edit' }, transitions: {}, startable: [], canManage: false, rowPredicate: {}, ...over,
});
type Base = { mapped: { key: string; label: string }[]; onDelete: 'keep' | 'mark' | 'delete'; mode: 'full' | 'incremental'; archived: boolean };
const base: Base = { mapped: [{ key: 'amount', label: 'Amount' }, { key: 'note', label: 'Note' }], onDelete: 'keep', mode: 'full', archived: false };
const refusal = (a: ResolvedAccess, over: Partial<Base> = {}) => importRefusal({ access: a, ...base, ...over });

describe('[inflow] import access: what an import-only holder may write', () => {
  test('view, create and edit on every filled column with no row scope: allowed', () => {
    expect(refusal(access())).toBeNull();
  });

  test('no view on the table', () => {
    expect(refusal(access({ actions: ['create', 'edit'] }))).toEqual({ reason: 'table_view', message: 'You need view on this table to import into it.' });
  });

  test('create or edit missing', () => {
    const want = { reason: 'table_write', message: 'You need create and edit on this table to import into it.' };
    expect(refusal(access({ actions: ['view', 'edit'] }))).toEqual(want);
    expect(refusal(access({ actions: ['view', 'create'] }))).toEqual(want);
  });

  test('a row scope on create or edit: an import writes across the table', () => {
    const want = { reason: 'row_scope', message: 'Your edit right on this table covers only some rows; an import writes across the table.' };
    expect(refusal(access({ rowPredicate: { edit: { sql: 'x', params: [] } } }))).toEqual(want);
    expect(refusal(access({ rowPredicate: { create: { sql: 'x', params: [] } } }))).toEqual(want);
    expect(refusal(access({ rowPredicate: { view: { sql: 'x', params: [] } } }))).toBeNull(); // a view scope does not limit what is written
  });

  test('a filled column below edit names the first such column by label; a missing column counts as hidden', () => {
    const msg = (label: string) => ({ reason: 'column_access', message: `You need edit on every column this import fills; ${label} is read-only for you.` });
    expect(refusal(access({ columns: { amount: 'edit', note: 'read' } }))).toEqual(msg('Note'));
    expect(refusal(access({ columns: { amount: 'read', note: 'read' } }))).toEqual(msg('Amount'));
    expect(refusal(access({ columns: { amount: 'edit' } }))).toEqual(msg('Note'));
  });

  test('a full sync that removes rows missing from the file needs delete', () => {
    const want = { reason: 'missing_rows_policy', message: 'This import removes rows missing from the file, which needs delete on this table.' };
    for (const onDelete of ['mark', 'delete'] as const) expect(refusal(access(), { onDelete })).toEqual(want);
    expect(refusal(access({ actions: ['view', 'create', 'edit', 'delete'] }), { onDelete: 'delete' })).toBeNull();
    expect(refusal(access(), { onDelete: 'delete', mode: 'incremental' })).toBeNull();
  });

  test('an archived table', () => {
    expect(refusal(access(), { archived: true })).toEqual({ reason: 'table_archived', message: 'This table is archived.' });
  });

  test('a delete right scoped to some rows does not cover the rows a full sync removes', () => {
    const scoped = access({ actions: ['view', 'create', 'edit', 'delete'], rowPredicate: { delete: { sql: 'x', params: [] } } });
    expect(refusal(scoped, { onDelete: 'delete' })).toEqual({ reason: 'row_scope', message: 'Your delete right on this table covers only some rows; this import removes rows across the table.' });
    expect(refusal(scoped, { onDelete: 'keep' })).toBeNull();
    expect(refusal(scoped, { onDelete: 'delete', mode: 'incremental' })).toBeNull();
  });

  test('the upsert key column counts as filled even when the mapping lists it', () => {
    expect(refusal(access({ columns: { amount: 'edit', note: 'edit', ext_id: 'read' } }), { mapped: [...base.mapped, { key: 'ext_id', label: 'Ext id' }] })).toMatchObject({ reason: 'column_access' });
  });
});
