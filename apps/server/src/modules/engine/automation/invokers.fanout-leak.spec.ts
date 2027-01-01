import { InvokersService } from './invokers.service';
import { registerTx } from '../../../db/metadata-cache';
import { hiddenAnywhere } from '../../rows/row-lock-hidden';

jest.mock('../../rows/row-lock-hidden', () => ({ hiddenAnywhere: jest.fn() }));

const TABLE = '11111111-1111-4111-8111-111111111111';
const OWN = '55555555-5555-4555-8555-555555555555';
const WF = '22222222-2222-4222-8222-222222222222';
const READY = '66666666-6666-4666-8666-666666666666';
const col = (key: string) => ({ id: `c-${key}`, key, type: 'text', deletedAt: null });
const meta = { table: { id: TABLE, columns: [col('code'), col('secret')], workflows: [] }, columnsByKey: new Map([['code', col('code')], ['secret', col('secret')]]) };
const EM2 = '77777777-7777-4777-8777-777777777777'; // a second emitting table (event-row cases)
const meta2 = { table: { id: EM2, columns: [col('code'), col('priv')], workflows: [] }, columnsByKey: new Map([['code', col('code')], ['priv', col('priv')]]) };

const readyMeta = { table: { id: READY, columns: [col('code'), col('secret')], workflows: [] }, columnsByKey: meta.columnsByKey };

/** `stored`: the invoker row an update reads (`#row`); every other lookup gets the same object, which has what they read. */
const written: unknown[] = []; // what an insert (`values`) or update (`set`) was given
const tx = (stored: Record<string, unknown> = {}): unknown => {
  const chain: unknown = new Proxy(() => undefined, {
    get: (_t, p) => (p === 'values' || p === 'set' ? (v: unknown) => (written.push(v), chain) : p === 'executeTakeFirst' || p === 'executeTakeFirstOrThrow' ? async () => ({ id: 'x', table_id: TABLE, payload_schema: {}, ...stored }) : p === 'then' ? undefined : chain),
    apply: () => chain,
  });
  return chain;
};

let accessFails = false; // effectiveAccess rejects (the saver cannot see the table)
let personRoles: string[] = ['member']; // the roles of the person a config apply names
const make = (canManage: boolean | ((tableId: string) => boolean), stored: Record<string, unknown> = {}, columns: Record<string, string> = { code: 'read', secret: 'read' }) => {
  const effectiveAccess = jest.fn(async (_c: unknown, tableId: string) => {
    if (accessFails) throw new Error('not found'); // a table the saver cannot see
    return { canManage: typeof canManage === 'function' ? canManage(tableId) : canManage, columns, rowPredicate: { view: null }, actions: ['view'] };
  });
  const effectiveAccessIn = jest.fn(async (_t: unknown, _a: unknown, tableId: string) => effectiveAccess(null, tableId)); // config apply: as the person's actor
  const svc = new InvokersService(
    { withTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx(stored)) } as never,
    { requireDesign: async () => undefined } as never,
    { load: async (_t: unknown, tableId: string) => (tableId === EM2 ? meta2 : tableId === READY ? readyMeta : meta) } as never,
    { effectiveAccess, effectiveAccessIn, actorForUserIn: async () => ({ roles: personRoles }) } as never,
    { invokerWriteBackLeaks: async () => ({ columns: [], emitters: [] }) } as never,
    {} as never,
  );
  return { svc };
};
const WS = '33333333-3333-4333-8333-333333333333';
const ctx = { workspaceId: WS, actor: { userId: 'u1' } } as never;
const mapping = { x: '$.payload.row.secret' };
const LEAK = /config\.fanOut copies column 'secret'/;
const eventInv = (extra: Record<string, unknown> = {}) => ({ kind: 'event', mode: 'start', config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}' } }, inputMapping: mapping, tableId: null, ...extra }) as never;

const emitting = jest.spyOn(InvokersService.prototype, 'emittersOfType'); // the SQL (an int case runs it); default: no emitter of the type

describe('[security] [access] [engine] a fan-out invoker copying a state-hidden column', () => {
  beforeEach(() => {
    (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret']));
    emitting.mockReset().mockResolvedValue([]);
  });

  test('event + fanOut: a saver without manage is refused', async () => {
    await expect(make(false).svc.create(ctx, WF, eventInv())).rejects.toThrow(LEAK);
  });

  test('schedule + fanOut: refused too', async () => {
    const inv = { kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{date}}' } }, inputMapping: mapping, tableId: null } as never;
    await expect(make(false).svc.create(ctx, WF, inv)).rejects.toThrow(LEAK);
  });

  test('row_updated whose fan-out table is NOT its own table: refused', async () => {
    const inv = { kind: 'row_updated', mode: 'start', config: { fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}' } }, inputMapping: mapping, tableId: OWN } as never;
    await expect(make(false).svc.create(ctx, WF, inv)).rejects.toThrow(LEAK);
  });

  test('config.input and config.payload copies are caught as well', async () => {
    const inv = eventInv({ inputMapping: {}, config: { eventType: 'po.done', input: { x: '$.payload.row.secret' }, fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}' } } });
    await expect(make(false).svc.create(ctx, WF, inv)).rejects.toThrow(LEAK);
    const sched = { kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *', payload: { x: '$.payload.row.secret' }, fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{date}}' } }, inputMapping: {}, tableId: null } as never;
    await expect(make(false).svc.create(ctx, WF, sched)).rejects.toThrow(LEAK);
  });

  test('a manager may save it, a readable column passes, a disabled invoker is not checked', async () => {
    await expect(make(true).svc.create(ctx, WF, eventInv())).rejects.not.toThrow(LEAK);
    await expect(make(false).svc.create(ctx, WF, eventInv({ inputMapping: { c: '$.payload.row.code' } }))).rejects.not.toThrow(LEAK);
    (hiddenAnywhere as jest.Mock).mockClear();
    await make(false).svc.create(ctx, WF, eventInv({ enabled: false })).catch(() => undefined);
    expect((hiddenAnywhere as jest.Mock).mock.calls).toHaveLength(0);
  });

  test('keyTemplate is a reference too: {{row.secret}} in it is refused', async () => {
    const inv = eventInv({ inputMapping: {}, config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{row.secret}}-{{eventId}}' } } });
    await expect(make(false).svc.create(ctx, WF, inv)).rejects.toThrow(LEAK);
    await expect(make(true).svc.create(ctx, WF, inv)).rejects.not.toThrow(LEAK);
  });
});

// Which rows match a filter is observable (which runs start), so a state-hidden column may not be filtered on either.
describe('[security] [access] [engine] a fan-out invoker FILTERING on a state-hidden column (a match oracle)', () => {
  const FILTER_LEAK = /config\.fanOut filters on column 'secret'/;
  const fo = (extra: Record<string, unknown>) => eventInv({ inputMapping: {}, config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}', ...extra } } });
  beforeEach(() => {
    (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret']));
  });

  test('fanOut.filters, fromEvent.filterRowsBy and the ready gate filters naming it are refused for a non-manager', async () => {
    const f = [{ column: 'secret', op: 'eq', value: 'x' }];
    await expect(make(false).svc.create(ctx, WF, fo({ filters: f }))).rejects.toThrow(FILTER_LEAK);
    await expect(make(false).svc.create(ctx, WF, fo({ fromEvent: { filterRowsBy: { secret: 'k' } } }))).rejects.toThrow(FILTER_LEAK);
    await expect(make(false).svc.create(ctx, WF, fo({ ready: { tableId: TABLE, filters: f, minRows: 1, waitHours: 1 } }))).rejects.toThrow(FILTER_LEAK);
  });

  test('a nested filter group is read too', async () => {
    const nested = [{ any: [{ column: 'code', op: 'eq', value: 'a' }, { column: 'secret', op: 'eq', value: 'x' }] }];
    await expect(make(false).svc.create(ctx, WF, fo({ filters: nested }))).rejects.toThrow(FILTER_LEAK);
  });

  test('the ready gate table is checked on its OWN hidden set: hidden there only -> refused; hidden on the fan-out table only -> the gate filter passes', async () => {
    const hiddenOn = (id: string) => (hiddenAnywhere as jest.Mock).mockImplementation(async (_tx: unknown, m: { table: { id: string } }) => (m.table.id === id ? new Set(['secret']) : new Set()));
    const f = [{ column: 'secret', op: 'eq', value: 'x' }];
    const code = [{ column: 'code', op: 'eq', value: 'a' }];
    const ready = (filters: unknown) => ({ ready: { tableId: READY, filters, minRows: 1, waitHours: 1 } });
    hiddenOn(READY);
    // 'secret' is readable on the fan-out table, so filtering the fan-out on it is fine; on the ready table it is hidden
    await expect(make(false).svc.create(ctx, WF, fo({ filters: f, ...ready(code) }))).rejects.not.toThrow(FILTER_LEAK);
    await expect(make(false).svc.create(ctx, WF, fo({ filters: code, ...ready(f) }))).rejects.toThrow(FILTER_LEAK);
    hiddenOn(TABLE);
    // hidden on the fan-out table only: the same column on the ready table is readable
    await expect(make(false).svc.create(ctx, WF, fo({ filters: code, ...ready(f) }))).rejects.not.toThrow(FILTER_LEAK);
    await expect(make(false).svc.create(ctx, WF, fo({ filters: f, ...ready(code) }))).rejects.toThrow(FILTER_LEAK);
  });

  test('a manager, a readable filter column and a disabled invoker pass', async () => {
    const f = [{ column: 'secret', op: 'eq', value: 'x' }];
    await expect(make(true).svc.create(ctx, WF, fo({ filters: f }))).rejects.not.toThrow(FILTER_LEAK);
    await expect(make(false).svc.create(ctx, WF, fo({ filters: [{ column: 'code', op: 'eq', value: 'a' }] }))).rejects.not.toThrow(FILTER_LEAK);
    await expect(make(false).svc.create(ctx, WF, eventInv({ enabled: false, inputMapping: {}, config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}', filters: f } } }))).rejects.not.toThrow(FILTER_LEAK);
  });
});

// `copyHidden`: the server's mark that the saver held manage on every table the fan-out names. The runner drops a state-hidden column per row and fails a hidden filter without it.
describe('[security] [access] [engine] the server stamps config.fanOut.copyHidden from the saver, never from the client', () => {
  const stampOf = (): unknown => {
    const row = written.map((w) => (w as { config?: string }).config).filter((c): c is string => typeof c === 'string').pop();
    return row === undefined ? undefined : (JSON.parse(row) as { fanOut?: { copyHidden?: boolean } }).fanOut?.copyHidden;
  };
  beforeEach(() => {
    written.length = 0;
    (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret']));
  });
  const readable = (extra: Record<string, unknown> = {}) => eventInv({ inputMapping: { c: '$.payload.row.code' }, ...extra });

  test('a manager saves it stamped; a non-manager saves it unstamped', async () => {
    await make(true).svc.create(ctx, WF, readable()).catch(() => undefined);
    expect(stampOf()).toBe(true);
    written.length = 0;
    await make(false).svc.create(ctx, WF, readable()).catch(() => undefined);
    expect(stampOf()).toBeUndefined();
  });

  test('a copyHidden sent by a non-manager client is ignored', async () => {
    const sent = readable({ config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}', copyHidden: true } } });
    await make(false).svc.create(ctx, WF, sent).catch(() => undefined);
    expect(stampOf()).toBeUndefined();
  });

  test('a manager on the fan-out table but NOT on the ready table: the flag is not stamped', async () => {
    const gated = readable({ config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}', ready: { tableId: READY, minRows: 1, waitHours: 1 } } } });
    await make((id) => id === TABLE).svc.create(ctx, WF, gated).catch(() => undefined);
    expect(written.some((w) => typeof (w as { config?: unknown }).config === 'string')).toBe(true); // it was saved
    expect(stampOf()).toBeUndefined();
    written.length = 0;
    await make(true).svc.create(ctx, WF, gated).catch(() => undefined);
    expect(stampOf()).toBe(true);
  });

  test('a copyHidden:true sent on a PATCH by a non-manager is ignored; the same PATCH by a manager is stamped by the server', async () => {
    const plainRow = { id: 'i', workflow_id: WF, kind: 'event', mode: 'start', config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}' } }, input_mapping: { c: '$.payload.row.code' }, signal_transition_key: null, table_id: null, enabled: true };
    const patch = { config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}', copyHidden: true } } } as never;
    await make(false, plainRow).svc.update(ctx, 'i', patch).catch(() => undefined);
    expect(stampOf()).toBeUndefined();
    written.length = 0;
    await make(true, plainRow).svc.update(ctx, 'i', patch).catch(() => undefined);
    expect(stampOf()).toBe(true);
  });

  test('a non-manager edit of a stamped invoker clears the stamp; a manager edit keeps it', async () => {
    const stampedRow = { id: 'i', workflow_id: WF, kind: 'event', mode: 'start', config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}', copyHidden: true } }, input_mapping: { c: '$.payload.row.code' }, signal_transition_key: null, table_id: null, enabled: true };
    await make(false, stampedRow).svc.update(ctx, 'i', { mode: 'start' } as never).catch(() => undefined);
    expect(stampOf()).toBeUndefined();
    written.length = 0;
    await make(true, stampedRow).svc.update(ctx, 'i', { mode: 'start' } as never).catch(() => undefined);
    expect(stampOf()).toBe(true);
  });
});

// An UPDATE re-checks the MERGED invoker, so a saver without manage cannot touch ANY field of a stored enabled invoker that copies a hidden column.
describe('[security] [access] [engine] updating a stored fan-out invoker that copies a state-hidden column', () => {
  const INV = '66666666-6666-4666-8666-666666666666';
  const stored = (over: Record<string, unknown> = {}) => ({
    id: INV,
    workflow_id: WF,
    kind: 'event',
    mode: 'start',
    config: { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}' } },
    input_mapping: mapping,
    signal_transition_key: null,
    table_id: null,
    enabled: true,
    ...over,
  });
  beforeEach(() => {
    (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret']));
    emitting.mockReset().mockResolvedValue([]);
  });

  test('a patch of ONLY a safe field (mode) or ONLY enabled:true is refused for a non-manager', async () => {
    await expect(make(false, stored()).svc.update(ctx, INV, { mode: 'start' } as never)).rejects.toThrow(LEAK);
    await expect(make(false, stored()).svc.update(ctx, INV, { enabled: true } as never)).rejects.toThrow(LEAK);
  });

  test('a cron change on a stored leaky enabled schedule is refused for a non-manager', async () => {
    const sched = stored({ kind: 'schedule', config: { cron: '0 9 * * *', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{date}}' } } });
    await expect(make(false, sched).svc.update(ctx, INV, { config: { cron: '0 10 * * *', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{date}}' } } } as never)).rejects.toThrow(LEAK);
  });

  test('disabling it is not refused; a manager is not refused for any of these', async () => {
    await expect(make(false, stored()).svc.update(ctx, INV, { enabled: false } as never)).rejects.not.toThrow(LEAK);
    await expect(make(true, stored()).svc.update(ctx, INV, { enabled: true } as never)).rejects.not.toThrow(LEAK);
  });

  test('deleting it does not run the check', async () => {
    (hiddenAnywhere as jest.Mock).mockClear();
    await make(false, stored()).svc.remove(ctx, INV).catch(() => undefined);
    expect((hiddenAnywhere as jest.Mock).mock.calls).toHaveLength(0);
  });
});

// An event invoker (fan-out or plain) may not copy a column of the EMITTING row the saver cannot read (state-hidden anywhere, or role-hidden): the tables are those of the
// enabled emitters of the type (`emittersOfType`, spied: its SQL is an int case). Judged by building the payload as each emitter does and rendering every reader of the invoker over it (`eventRowLeaks`).
describe('[security] [access] [engine] an event invoker copying an unreadable column of the emitting row', () => {
  const EV = /copies column '(\w+)' of the event's row/;
  const fanCfg = { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{eventId}}' } };
  const fan = (inputMapping: unknown, config: Record<string, unknown> = fanCfg) => ({ kind: 'event', mode: 'start', config, inputMapping, tableId: null }) as never;
  const plainInv = (inputMapping: unknown, extra: Record<string, unknown> = {}) => ({ kind: 'event', mode: 'start', config: { eventType: 'po.done' }, inputMapping, tableId: null, ...extra }) as never;
  const em = (tableId: string, payloadMapping: Record<string, unknown> = {}) => ({ tableId, payloadMapping });
  const hiddenOn = (byTable: Record<string, string[]>) => (hiddenAnywhere as jest.Mock).mockImplementation(async (_tx: unknown, m: { table: { id: string } }) => new Set(byTable[m.table.id] ?? []));

  beforeEach(() => {
    (hiddenAnywhere as jest.Mock).mockReset();
    emitting.mockReset().mockResolvedValue([em(TABLE)]);
    hiddenOn({ [TABLE]: ['secret'] });
    accessFails = false;
    personRoles = ['member'];
  });

  // round 4
  const owner = { workspaceId: WS, actor: { userId: 'u1', roles: ['owner'] } } as never;
  const noPerson = { workspaceId: WS, actor: {} } as never;
  const create = (c: unknown, inv: unknown, inTx = false) => {
    const { svc } = make(false);
    const t = tx() as object;
    registerTx(t, { workspaceId: WS });
    return inTx ? svc.createInTx(t as never, c as never, WF, inv as never, 'k') : svc.create(c as never, WF, inv as never);
  };

  test('an UNBOUND emitter (tableId null) with an empty mapping: its run context is open, so a non-manager reading it is refused, an owner/admin is not', async () => {
    emitting.mockResolvedValue([{ tableId: null, payloadMapping: {} }]);
    await expect(create(ctx, plainInv({ s: '$.payload.row.secret' }))).rejects.toThrow(/context/);
    await expect(create(ctx, plainInv({}))).rejects.toThrow(/context/);
    await expect(create(ctx, fan({ s: '$.payload.event.row.secret' }))).rejects.toThrow(/context/);
    await expect(create(owner, plainInv({ s: '$.payload.row.secret' }))).rejects.not.toThrow(/context/);
    personRoles = ['admin'];
    await expect(create(ctx, plainInv({}), true)).rejects.not.toThrow(/context/); // config apply: the person is an admin
  });

  test('a BOUND emitter whose mapping reads the context / function results: any other key is open to a non-manager, a table manager is exempt', async () => {
    emitting.mockResolvedValue([em(TABLE, { f: '$.transforms.fn.out' })]);
    await expect(create(ctx, plainInv({ s: '$.payload.f' }))).rejects.toThrow(/context/);
    await expect(make(true).svc.create(ctx, WF, plainInv({ s: '$.payload.f' }))).rejects.not.toThrow(/context/);
  });

  test('an emitter with target `invoker` is read for ITS invoker id: the id is passed to the SQL', async () => {
    await create(ctx, plainInv({ s: '$.payload.row.secret' })).catch(() => undefined);
    expect(emitting.mock.calls[0]!.slice(1)).toEqual([WS, 'po.done', expect.stringMatching(/.+/)]);
    // a non-event invoker is read as well (event type ''), but only through such an emitter
    emitting.mockClear();
    const hook = { kind: 'row_created', mode: 'start', config: {}, inputMapping: { s: '$.payload.row.secret' }, tableId: OWN } as never;
    emitting.mockResolvedValue([em(TABLE)]);
    await expect(create(ctx, hook)).rejects.toThrow(EV);
    expect(emitting.mock.calls[0]!.slice(1, 3)).toEqual([WS, '']);
  });

  test('a MASKED column counts as unreadable (the cell would be copied in clear), like hidden', async () => {
    hiddenOn({});
    await expect(make(false, {}, { code: 'read', secret: 'masked' }).svc.create(ctx, WF, plainInv({ s: '$.payload.row.secret' }))).rejects.toThrow(/column 'secret'/);
    await expect(make(false, {}, { code: 'read', secret: 'edit' }).svc.create(ctx, WF, plainInv({ s: '$.payload.row.secret' }))).rejects.not.toThrow(EV);
  });

  test('a table the saver cannot see (access rejects) is refused: every column unreadable, not an exemption', async () => {
    hiddenOn({});
    accessFails = true;
    await expect(create(ctx, plainInv({ s: '$.payload.row.code' }))).rejects.toThrow(/column 'code'/);
  });

  test('config apply with NO person fails closed: not a manager, every column unreadable', async () => {
    hiddenOn({});
    await expect(create(noPerson, plainInv({ s: '$.payload.row.code' }), true)).rejects.toThrow(/column 'code'/);
    emitting.mockResolvedValue([{ tableId: null, payloadMapping: {} }]);
    await expect(create(noPerson, plainInv({}), true)).rejects.toThrow(/context/);
  });

  test('config apply judges the PERSON (their access), not the key', async () => {
    await expect(create(ctx, plainInv({ s: '$.payload.row.secret' }), true)).rejects.toThrow(EV);
  });

  test('a fan-out copying event.row.<hidden> is refused for a non-manager, naming the column', async () => {
    await expect(make(false).svc.create(ctx, WF, fan({ s: '$.payload.event.row.secret' }))).rejects.toThrow(EV);
    await expect(make(false).svc.create(ctx, WF, fan({ s: '{{$.payload.event.row.secret}}' }))).rejects.toThrow(/column 'secret'/);
  });

  test('a PLAIN event invoker copying payload.row.<hidden> or the whole row is refused', async () => {
    await expect(make(false).svc.create(ctx, WF, plainInv({ s: '$.payload.row.secret' }))).rejects.toThrow(EV);
    await expect(make(false).svc.create(ctx, WF, plainInv({ s: '$.payload.row' }))).rejects.toThrow(EV);
  });

  test('an empty or null mapping (the child gets the whole payload) is refused, a visible-only mapping is not', async () => {
    await expect(make(false).svc.create(ctx, WF, plainInv({}))).rejects.toThrow(EV);
    await expect(make(false).svc.create(ctx, WF, plainInv(null))).rejects.toThrow(EV);
    await expect(make(false).svc.create(ctx, WF, plainInv({ c: '$.payload.row.code' }))).rejects.not.toThrow(EV);
  });

  test('fromEvent.filterRowsBy over a hidden column is an oracle: refused', async () => {
    const cfg = { ...fanCfg, fanOut: { ...fanCfg.fanOut, fromEvent: { filterRowsBy: { code: 'row.secret' } } } };
    await expect(make(false).svc.create(ctx, WF, fan({ c: '$.payload.event.row.code' }, cfg))).rejects.toThrow(EV);
  });

  test('a ROLE-hidden column (no state hides it) is refused; so is a table the saver cannot see', async () => {
    hiddenOn({});
    await expect(make(false, {}, { code: 'read', secret: 'hidden' }).svc.create(ctx, WF, plainInv({ s: '$.payload.row.secret' }))).rejects.toThrow(EV);
    await expect(make(false, {}, { code: 'read' }).svc.create(ctx, WF, plainInv({ s: '$.payload.row.secret' }))).rejects.toThrow(EV); // not in the saver's columns
  });

  test('a manager of the emitting table is exempt (wb#934)', async () => {
    await expect(make(true).svc.create(ctx, WF, plainInv({ s: '$.payload.row.secret' }))).rejects.not.toThrow(EV);
    await expect(make(true).svc.create(ctx, WF, fan({ s: '$.payload.event.row.secret' }))).rejects.not.toThrow(EV);
  });

  test('EVERY emitting table counts: the hidden column of the SECOND table alone refuses', async () => {
    emitting.mockResolvedValue([em(TABLE), em(EM2)]);
    hiddenOn({ [TABLE]: [], [EM2]: ['priv'] });
    await expect(make(false).svc.create(ctx, WF, plainInv({ p: '$.payload.row.priv' }))).rejects.toThrow(/column 'priv'/);
    // the saver manages the second one only: the first still has nothing hidden, so a column hidden there is what matters
    hiddenOn({ [TABLE]: ['secret'], [EM2]: [] });
    await expect(make((t) => t === EM2, {}).svc.create(ctx, WF, plainInv({ s: '$.payload.row.secret' }))).rejects.toThrow(/column 'secret'/);
  });

  test('each reader is fed: config.input alone, keyTemplate alone and a signal correlationPath alone are refused', async () => {
    const ok = { c: '$.payload.row.code' };
    await expect(make(false).svc.create(ctx, WF, plainInv(ok, { config: { eventType: 'po.done', input: { x: '$.payload.row.secret' } } }))).rejects.toThrow(/column 'secret'/);
    const keyed = { eventType: 'po.done', fanOut: { tableId: TABLE, keyTemplate: 'r-{{rowId}}-{{payload.event.row.secret}}-{{eventId}}' } };
    await expect(make(false).svc.create(ctx, WF, fan({ c: '$.payload.event.row.code' }, keyed))).rejects.toThrow(/column 'secret'/);
    const sig = { mode: 'signal', signalTransitionKey: 'go', config: { eventType: 'po.done', correlationPath: 'row.secret' } };
    await expect(make(false).svc.create(ctx, WF, plainInv(ok, sig))).rejects.toThrow(/column 'secret'/);
    // the same invokers reading only readable cells are not refused by this check
    await expect(make(false).svc.create(ctx, WF, plainInv(ok, { mode: 'signal', signalTransitionKey: 'go', config: { eventType: 'po.done', correlationPath: 'row.code' } }))).rejects.not.toThrow(EV);
  });

  test("a MAPPED emitter's own payload is what is read: payload.sec (= row.secret) is refused, a mapping that publishes only code is not", async () => {
    emitting.mockResolvedValue([em(TABLE, { sec: '$.row.secret' })]);
    await expect(make(false).svc.create(ctx, WF, plainInv({ s: '$.payload.sec' }))).rejects.toThrow(/column 'secret'/);
    emitting.mockResolvedValue([em(TABLE, { code: '$.row.code' })]);
    await expect(make(false).svc.create(ctx, WF, plainInv({}))).rejects.not.toThrow(EV);
  });

  test('a disabled invoker is not checked (the emitting tables are not even read)', async () => {
    emitting.mockClear();
    await make(false).svc.create(ctx, WF, plainInv({ s: '$.payload.row.secret' }, { enabled: false })).catch(() => undefined);
    expect(emitting).not.toHaveBeenCalled();
  });

  test('no emitter of the type (nothing emits event.row): not refused', async () => {
    emitting.mockResolvedValue([]);
    await expect(make(false).svc.create(ctx, WF, plainInv({}))).rejects.not.toThrow(EV);
  });

  test('an update re-checks the merged invoker: enabling a stored leaking one is refused for a non-manager', async () => {
    const stored = { id: 'i', workflow_id: WF, kind: 'event', mode: 'start', config: { eventType: 'po.done' }, input_mapping: { s: '$.payload.row.secret' }, signal_transition_key: null, table_id: null, enabled: false };
    await expect(make(false, stored).svc.update(ctx, 'i', { enabled: true } as never)).rejects.toThrow(EV);
  });
});

// (ACCESS-LOCK-HIDDEN-EVENT-RUNTIME-MASK) a PLAIN event invoker carries the server-owned top-level `config.copyHidden` when the saver manages every emitting table (or is owner/admin
// with no emitter yet); the invoke handler masks the event payload by the locks of the moment for any invoker without it.
describe('[security] [access] [engine] the server stamps config.copyHidden on a plain event invoker from the saver, never from the client', () => {
  const markOf = (): unknown => {
    const row = written.map((w) => (w as { config?: string }).config).filter((c): c is string => typeof c === 'string').pop();
    return row === undefined ? undefined : (JSON.parse(row) as { copyHidden?: unknown }).copyHidden;
  };
  const plain = (config: Record<string, unknown> = {}) => ({ kind: 'event', mode: 'start', config: { eventType: 'po.done', ...config }, inputMapping: { c: '$.payload.row.code' }, tableId: null }) as never;
  beforeEach(() => {
    written.length = 0;
    (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret']));
    emitting.mockReset().mockResolvedValue([{ tableId: TABLE, payloadMapping: {} }]);
  });

  test('a manager of the emitting table: stamped with that table; a non-manager: not stamped', async () => {
    await make(true).svc.create(ctx, WF, plain()).catch(() => undefined);
    expect(markOf()).toEqual([TABLE]); // the tables the saver managed, not a blanket true
    written.length = 0;
    await make(false).svc.create(ctx, WF, plain()).catch(() => undefined);
    expect(markOf()).toBeUndefined();
  });

  test('a mark sent by a non-manager client is dropped', async () => {
    await make(false).svc.create(ctx, WF, plain({ copyHidden: true })).catch(() => undefined);
    expect(markOf()).toBeUndefined();
  });

  test('managing one of two emitting tables is not enough', async () => {
    emitting.mockResolvedValue([{ tableId: TABLE, payloadMapping: {} }, { tableId: EM2, payloadMapping: {} }]);
    await make((id) => id === TABLE).svc.create(ctx, WF, plain()).catch(() => undefined);
    expect(markOf()).toBeUndefined();
  });

  test('no emitter yet: only an owner or admin is stamped', async () => {
    emitting.mockResolvedValue([]);
    const owner = { workspaceId: WS, actor: { userId: 'u1', roles: ['owner'] } } as never;
    await make(false).svc.create(owner, WF, plain()).catch(() => undefined);
    expect(markOf()).toBe(true);
    written.length = 0;
    await make(false).svc.create(ctx, WF, plain()).catch(() => undefined);
    expect(markOf()).toBeUndefined();
  });
});
