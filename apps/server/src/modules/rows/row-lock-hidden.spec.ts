import type { TableMeta } from '@wb/types';
import { locksFor } from '../access/workflow-access.service';
import { lockDropFor, lockedAccess, lockHiddenForRows, lockOmitSet, hiddenReadKeys } from './row-lock-hidden';

jest.mock('../access/workflow-access.service', () => ({ locksFor: jest.fn() }));
const locks = locksFor as jest.Mock;

const col = (key: string, extra: Record<string, unknown> = {}) => ({ id: `id-${key}`, key, physicalName: `c_${key}`, deletedAt: null, calc: null, calcHiddenOverride: false, isSystem: false, ...extra });
const cols = [
  col('status'),
  col('secret'),
  col('open'),
  col('double', { calc: { inputs: { a: { column: 'secret' } } } }),
  col('quad', { calc: { inputs: { a: { column: 'double' } } } }),
  col('plain_calc', { calc: { inputs: { a: { column: 'open' } } } }),
];
const meta = (workflows = true) => ({
  table: { workspaceId: 'ws', workflows: workflows ? [{ workflowId: 'wf', statusColumnId: 'id-status' }] : [], columns: cols },
  columnsByKey: new Map(cols.map((c) => [c.key, c])),
}) as unknown as TableMeta;

const USER = { kind: 'user' as const };
const rec = (id: string, status: string | null) => ({ id, c_status: status });

beforeEach(() => locks.mockReset());

describe('[rows] lockDropFor (D4: by actor kind, not by canManage alone)', () => {
  it.each([
    ['a user without manage', { kind: 'user' as const }, false, true],
    ['an API key', { kind: 'system' as const, apiKeyId: 'k' }, false, true],
    ['a user with manage', { kind: 'user' as const }, true, false],
    ['a workflow actor', { kind: 'workflow' as const }, false, false],
    ['an inflow actor', { kind: 'inflow' as const }, false, false],
    ['a system actor', { kind: 'system' as const }, false, false],
  ])('%s', (_n, actor, canManage, want) => {
    expect(lockDropFor(actor, { canManage })).toBe(want);
  });
});

describe('[rows] lockOmitSet', () => {
  it('adds a calculated column over a calculated column over the locked one, at any depth, and not an unrelated calc', () => {
    expect([...lockOmitSet(meta(), new Set(['secret']))].sort()).toEqual(['double', 'quad', 'secret']);
  });
  it('is empty with nothing locked', () => {
    expect(lockOmitSet(meta(), new Set()).size).toBe(0);
  });
});

describe('[rows] lockHiddenForRows', () => {
  it('gives an exempt actor an empty map without a lookup', async () => {
    const m = await lockHiddenForRows({} as never, meta(), { canManage: true }, USER, [rec('1', 'locked')]);
    expect(m.size).toBe(0);
    const w = await lockHiddenForRows({} as never, meta(), { canManage: false }, { kind: 'workflow' }, [rec('1', 'locked')]);
    expect(w.size).toBe(0);
    expect(locks).not.toHaveBeenCalled();
  });

  it('omits the locked column and the calcs over it only for a row in the locked state, one lookup per distinct status', async () => {
    locks.mockImplementation(async (_tx, _ws, _t, statuses) => (statuses.status === 'locked' ? { secret: { level: 'hidden', state: 'locked' } } : {}));
    const m = await lockHiddenForRows({} as never, meta(), { canManage: false }, USER, [rec('1', 'locked'), rec('2', 'open'), rec('3', 'locked')]);
    expect([...m.get('1')!].sort()).toEqual(['double', 'quad', 'secret']);
    expect(m.has('2')).toBe(false);
    expect(m.get('3')).toEqual(m.get('1'));
    expect(locks).toHaveBeenCalledTimes(2);
  });

  it('a read lock changes nothing on reads', async () => {
    locks.mockResolvedValue({ secret: { level: 'read', state: 'locked' } });
    expect((await lockHiddenForRows({} as never, meta(), { canManage: false }, USER, [rec('1', 'locked')])).size).toBe(0);
  });

  it('a row with no status keeps every value (D9)', async () => {
    locks.mockImplementation(async (_tx, _ws, _t, statuses) => (statuses.status === null ? {} : { secret: { level: 'hidden', state: 'x' } }));
    expect((await lockHiddenForRows({} as never, meta(), { canManage: false }, USER, [rec('1', null)])).size).toBe(0);
  });

  it('a table with no workflow is not looked up', async () => {
    expect((await lockHiddenForRows({} as never, meta(false), { canManage: false }, USER, [rec('1', 'locked')])).size).toBe(0);
    expect(locks).not.toHaveBeenCalled();
  });
});

describe('[rows] hiddenReadKeys and lockedAccess', () => {
  it('asks for the status columns only for a dropped actor on a table with a workflow', () => {
    expect(hiddenReadKeys(meta(), USER, { canManage: false })).toEqual(['status']);
    expect(hiddenReadKeys(meta(), USER, { canManage: true })).toEqual([]);
    expect(hiddenReadKeys(meta(false), USER, { canManage: false })).toEqual([]);
  });
  it('lowers the omitted columns to hidden and leaves the original alone', () => {
    const access = { columns: { a: 'edit', b: 'read' } } as { columns: Record<string, 'edit' | 'read' | 'hidden'> };
    const out = lockedAccess(access, new Set(['b']));
    expect(out.columns).toEqual({ a: 'edit', b: 'hidden' });
    expect(access.columns).toEqual({ a: 'edit', b: 'read' });
    expect(lockedAccess(access, undefined)).toBe(access);
  });
});

describe('[rows] lockHiddenForRows fails closed without the status column', () => {
  it('a record read without its status drops every column some state hides', async () => {
    // the lookup is the one raw query `hiddenAnywhere` runs; drive it through a fake executor
    const exec = jest.fn().mockResolvedValue({ rows: [{ column_id: 'id-secret' }] });
    const fakeTx = { getExecutor: () => ({ transformQuery: (n: unknown) => n, compileQuery: () => ({ sql: '', parameters: [] }), executeQuery: exec, provideConnection: async (f: (c: unknown) => unknown) => f({ executeQuery: exec }) }) } as never;
    const m = await lockHiddenForRows(fakeTx, meta(), { canManage: false }, USER, [{ id: '1' }]);
    expect([...(m.get('1') ?? [])].sort()).toEqual(['double', 'quad', 'secret']);
    expect(locks).not.toHaveBeenCalled();
  });
});
