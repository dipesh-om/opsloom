import { InvokersService } from './invokers.service';
import { hiddenAnywhere } from '../../rows/row-lock-hidden';

jest.mock('../../rows/row-lock-hidden', () => ({ hiddenAnywhere: jest.fn() }));

const TABLE = '11111111-1111-4111-8111-111111111111';
const WF = '22222222-2222-4222-8222-222222222222';
const cols = ['code', 'secret'].map((key) => ({ key, deletedAt: null }));

/** A transaction whose every query chain resolves to one row: enough to reach (and pass) `#check`. */
const tx = (): unknown => {
  const chain: unknown = new Proxy(() => undefined, {
    get: (_t, p) => (p === 'executeTakeFirst' || p === 'executeTakeFirstOrThrow' ? async () => ({ id: 'x', table_id: TABLE }) : p === 'then' ? undefined : chain),
    apply: () => chain,
  });
  return chain;
};

const make = (canManage: boolean, writeBackLeaks: string[] = []) => {
  const invokerWriteBackLeaks = jest.fn(async () => ({ columns: writeBackLeaks, emitters: writeBackLeaks.length ? [{ id: 'em1', version: 'draft' }] : [] }));
  const effectiveAccess = jest.fn(async () => ({ canManage }));
  const svc = new InvokersService(
    { withTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx()) } as never,
    { requireDesign: async () => undefined } as never,
    { load: async () => ({ table: { columns: cols, workflows: [] }, columnsByKey: new Map() }) } as never,
    { effectiveAccess } as never,
    { invokerWriteBackLeaks } as never,
    {} as never,
  );
  return { svc, effectiveAccess, invokerWriteBackLeaks };
};
const ctx = { workspaceId: '33333333-3333-4333-8333-333333333333', actor: { userId: 'u1' } } as never;
const input = (extra: Record<string, unknown>) => ({ kind: 'row_created', mode: 'start', config: {}, tableId: TABLE, ...extra }) as never;

describe('[security] [access] [engine] the invoker leak check in #check', () => {
  beforeEach(() => {
    (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret']));
  });

  test('a saver without manage is refused a mapping that copies a hidden column', async () => {
    const { svc } = make(false);
    await expect(svc.create(ctx, WF, input({ inputMapping: { x: '$.payload.row.secret' } }))).rejects.toMatchObject({ code: 'validation_failed' });
  });

  test('config.input of a create_row_and_start invoker is checked like the mapping', async () => {
    const { svc } = make(false);
    await expect(svc.create(ctx, WF, input({ mode: 'create_row_and_start', config: { input: { x: '$.payload.row.secret' } } }))).rejects.toMatchObject({ code: 'validation_failed' });
  });

  test('a table manager may save it', async () => {
    const { svc } = make(true);
    await expect(svc.create(ctx, WF, input({ inputMapping: { x: '$.payload.row.secret' } }))).rejects.not.toMatchObject({ code: 'validation_failed', details: { field: 'inputMapping' } });
  });

  test('a readable mapping passes without manage', async () => {
    const { svc } = make(false);
    await expect(svc.create(ctx, WF, input({ inputMapping: { c: '$.payload.row.code' } }))).rejects.not.toMatchObject({ details: { field: 'inputMapping' } });
  });

  test('a disabled invoker is not checked (disabling a leaking one stays possible)', async () => {
    const { svc, effectiveAccess } = make(false);
    await svc.create(ctx, WF, input({ enabled: false, inputMapping: { x: '$.payload.row.secret' } })).catch(() => undefined);
    expect((hiddenAnywhere as jest.Mock).mock.calls).toHaveLength(0);
    expect(effectiveAccess.mock.calls).toHaveLength(0);
  });

  // ACCESS-LOCK-HIDDEN-EMITTER-INVOKER-SAVE-RECHECK
  test('a saver without manage is refused a row invoker when a connector write-back of the workflow sends a hidden column', async () => {
    const { svc, invokerWriteBackLeaks } = make(false, ['secret']);
    await expect(svc.create(ctx, WF, input({}))).rejects.toMatchObject({ code: 'validation_failed', details: { field: 'emitters', columns: ['secret'], emitters: [{ id: 'em1', version: 'draft' }] } });
    expect((invokerWriteBackLeaks.mock.calls[0] as unknown[]).slice(1)).toEqual(['33333333-3333-4333-8333-333333333333', WF, TABLE]);
  });

  test('the refusal names the key and the emitter only, and a table manager is not refused', async () => {
    const refused = make(false, ['secret']);
    await expect(refused.svc.create(ctx, WF, input({}))).rejects.toThrow(/column 'secret'/);
    const manager = make(true, ['secret']);
    const err = await manager.svc.create(ctx, WF, input({})).catch((e: unknown) => e);
    expect(err).not.toMatchObject({ details: { field: 'emitters' } });
    expect(manager.invokerWriteBackLeaks).toHaveBeenCalled();
    expect(manager.effectiveAccess).toHaveBeenCalled();
  });

  test('a disabled invoker is not re-judged against the write-backs (disabling stays possible)', async () => {
    const { svc, invokerWriteBackLeaks } = make(false, ['secret']);
    await svc.create(ctx, WF, input({ enabled: false })).catch(() => undefined);
    expect(invokerWriteBackLeaks).not.toHaveBeenCalled();
  });

  test('nothing sent: the invoker is not refused on the write-back ground', async () => {
    const { svc, invokerWriteBackLeaks } = make(false, []);
    const err = await svc.create(ctx, WF, input({})).catch((e: unknown) => e);
    expect(err).not.toMatchObject({ details: { field: 'emitters' } });
    expect(invokerWriteBackLeaks).toHaveBeenCalledTimes(1);
  });
});
