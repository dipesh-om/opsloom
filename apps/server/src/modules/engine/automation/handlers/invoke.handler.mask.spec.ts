import { InvokeHandler } from './invoke.handler';
import { hiddenAnywhere } from '../../../rows/row-lock-hidden';

jest.mock('../../../rows/row-lock-hidden', () => ({ hiddenAnywhere: jest.fn() }));
jest.mock('../outbox', () => ({ eventPayloadMismatch: async () => null }));

// (ACCESS-LOCK-HIDDEN-EVENT-RUNTIME-MASK) the mask branch of InvokeHandler.prepare: an emitter-built payload is masked for an invoker without the server's mark; never for a marked one, a row-kind job, or a job with no run.

const WS = '33333333-3333-4333-8333-333333333333';
const INV = '44444444-4444-4444-8444-444444444444';
const RUN = '55555555-5555-4555-8555-555555555555';
const TABLE = '66666666-6666-4666-8666-666666666666';

const tables = (invoker: Record<string, unknown>, runTable: string | null = TABLE) => {
  const data: Record<string, unknown> = { invokers: invoker, workspaces: { max_invoke_depth: 10 }, workflow_runs: runTable === null ? undefined : { table_id: runTable } };
  return {
    selectFrom: (name: string) => {
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'selectAll', 'where']) chain[m] = () => chain;
      chain.executeTakeFirst = async () => data[name];
      chain.executeTakeFirstOrThrow = async () => data[name];
      return chain;
    },
  } as never;
};
const invoker = (over: Record<string, unknown> = {}) => ({ id: INV, workflow_id: 'w', kind: 'event', mode: 'start', enabled: true, config: { eventType: 'e.done' }, input_mapping: { s: '$.payload.row.secret', c: '$.payload.row.code', k: '$.payload.input' }, signal_transition_key: null, table_id: null, ...over });
const job = (payload: Record<string, unknown>, runId: string | null = RUN) => ({ workspaceId: WS, payload: { invokerId: INV, ...payload }, depth: 1, runId, rootRunId: null, attempts: 0, maxAttempts: 3, id: 'j', idempotencyKey: 'k' }) as never;
const emitted = { payload: { input: { a: 1 }, secret: 'S', code: 'C', row: { secret: 'S', code: 'C' } }, eventId: 'ev1', eventType: 'e.done' };
const make = () => new InvokeHandler({} as never, {} as never, {} as never, {} as never, { load: async () => ({}) } as never);
const inputOf = async (tx: never, j: never) => ((await make().prepare(tx, j)).request as unknown as { input: Record<string, unknown> }).input;

describe('[security] [access] [engine] InvokeHandler.prepare masks an emitter payload by the locks of the moment', () => {
  beforeEach(() => (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret'])));

  test('no mark: the hidden cell is gone before the mapping renders; readable cells and the context key `input` stay', async () => {
    const input = await inputOf(tables(invoker()), job(emitted));
    expect(input.s ?? null).toBeNull();
    expect(input.c).toBe('C');
    expect(input.k).toEqual({ a: 1 });
  });

  test('a hidden column named like an engine key (`input`) does not break the mapping', async () => {
    (hiddenAnywhere as jest.Mock).mockResolvedValue(new Set(['input']));
    const input = await inputOf(tables(invoker()), job(emitted));
    expect(input.k).toEqual({ a: 1 });
  });

  test('with the server mark: untouched (a manager keeps copying)', async () => {
    const input = await inputOf(tables(invoker({ config: { eventType: 'e.done', copyHidden: true } })), job(emitted));
    expect(input.s).toBe('S');
  });

  test('a mark that lists tables exempts only those: the run\'s table in the list is untouched, another table is masked (an emitter added later)', async () => {
    const OTHER = '77777777-7777-4777-8777-777777777777';
    expect((await inputOf(tables(invoker({ config: { eventType: 'e.done', copyHidden: [TABLE] } })), job(emitted))).s).toBe('S');
    expect((await inputOf(tables(invoker({ config: { eventType: 'e.done', copyHidden: [OTHER] } })), job(emitted))).s ?? null).toBeNull();
  });

  test('a row-kind job (no eventType in its payload) is untouched even when a run made the edit', async () => {
    const input = await inputOf(tables(invoker({ kind: 'row_updated', config: {} })), job({ payload: emitted.payload, eventId: 'ev1' }));
    expect(input.s).toBe('S');
    expect(hiddenAnywhere).not.toHaveBeenCalled();
  });

  test('no run on the job: nothing to look up, untouched', async () => {
    const input = await inputOf(tables(invoker()), job(emitted, null));
    expect(input.s).toBe('S');
  });

  test('the request hash is over what was sent: a retry after a lock change is the same request', async () => {
    const a = (await make().prepare(tables(invoker()), job(emitted))) as unknown as { requestHash: string };
    (hiddenAnywhere as jest.Mock).mockResolvedValue(new Set());
    const b = (await make().prepare(tables(invoker()), job(emitted))) as unknown as { requestHash: string };
    expect(a.requestHash).toBe(b.requestHash);
  });
});
