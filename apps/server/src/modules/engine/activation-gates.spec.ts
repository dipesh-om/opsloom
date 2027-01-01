// LIM-UNPUBLISH-T3: the publish gates, extracted so the unpublish fallback can run the same ones. Each returns `ok: false` with its code for a graph
// that makes publish throw today, and `gateError` rebuilds the exact error publish throws. Fictional data only.
import type { TenantContext } from '../../common/request-context';
import { PlatformError } from '../../common/errors';
import { ActivationGates, gateError } from './activation-gates';
import type { GraphSnapshot } from './graph.repo';

jest.mock('../tables/permission', () => ({ hasPermission: jest.fn(async () => false) }));

const ctxOf = (role: string): TenantContext => ({ workspaceId: 'ws-1', actor: { kind: 'user', userId: 'u-1', roles: [role], attributes: {} }, requestId: 'req-gates' });
const MEMBER = ctxOf('member');
const OWNER = ctxOf('owner');

/** A query builder that answers every chain with `rows` (the gates only read through `execute*`). */
const fakeTx = (rows: unknown[] = []): never => {
  const q: unknown = new Proxy(() => undefined, {
    get: (_t, prop) => {
      if (prop === 'execute') return async () => rows;
      if (prop === 'executeTakeFirst') return async () => rows[0];
      if (prop === 'executeTakeFirstOrThrow') return async () => rows[0];
      return () => q;
    },
  });
  return { selectFrom: () => q } as never;
};

const SCOPE = { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] };
const transition = (over: Record<string, unknown>) => ({ id: 't', key: 'k', fromStateKey: 'review', toStateKey: 'done', hubScope: null, systemOnly: false, mappings: {}, transforms: [], checks: [], commitEffects: [], readAs: null, ...over });
const graph = (transitions: unknown[], over: Record<string, unknown> = {}): GraphSnapshot =>
  ({ version: { id: 'v-1', startChecks: [], startEffects: [] }, workflow: { id: 'wf-1' }, binding: null, transitions, states: [], emitters: [], ...over }) as never;

describe('[engine] activation gates', () => {
  const written: { action: string }[] = [];
  const audit = { write: jest.fn(async (_tx: unknown, _ctx: unknown, e: { action: string }) => void written.push(e)) };
  const db = { withTenant: jest.fn(async (_ctx: unknown, fn: (tx: never) => Promise<unknown>) => fn(fakeTx())) };
  const gates = new ActivationGates(db as never, audit as never);
  beforeEach(() => {
    written.length = 0;
    audit.write.mockClear();
    db.withTenant.mockClear();
  });

  test('[engine] each gate returns ok:false with its code for a graph that makes publish throw today', async () => {
    const oldScoped = [{ key: 'approve', hub_scope: SCOPE, from_key: 'review', to_key: 'done' }];
    const ledger = { kind: 'ledger_post', key: 'post_fee', ledger: { lines: [{ account: 'fees', bucket: 'main', amount: 1, side: 'debit' }] } };
    const cases: { gate: string; code: string; run: () => Promise<{ ok: boolean; code?: string }> }[] = [
      {
        gate: 'validation',
        code: 'validation',
        run: () => gates.gateValidation(fakeTx(), MEMBER, 'v-1', { reportInTx: async () => ({ problems: [{ level: 'error', code: 'no_initial_state', message: 'No initial state', path: 'states' }] }) } as never),
      },
      { gate: 'hub scope dropped', code: 'hub_scope', run: () => gates.gateHubScopesKept(fakeTx(oldScoped), MEMBER, graph([transition({ key: 'approve' })]), 'v-0') },
      {
        gate: 'hub scope sidestepped',
        code: 'hub_scope_bypass',
        run: () => gates.gateHubScopeStrict(fakeTx(), MEMBER, graph([transition({ key: 'a', hubScope: SCOPE }), transition({ key: 'b' })])),
      },
      { gate: 'ledger post without the right', code: 'ledger_post', run: () => gates.gateLedgerPost(fakeTx(), MEMBER, graph([transition({ commitEffects: [ledger] })]), true) },
      {
        gate: 'read as on a table nobody checked',
        code: 'read_as',
        run: () =>
          gates.gateReadAs(fakeTx(), MEMBER, graph([transition({ readAs: 'workflow', checks: [{ function: { functionId: 'f-1', bindings: [{ kind: 'row' }] } }] })], { binding: { tableId: 'tb-1', startChecks: [] } }), new Set()),
      },
    ];
    for (const c of cases) {
      const r = await c.run();
      expect([c.gate, r.ok, r.code]).toEqual([c.gate, false, c.code]);
    }
  });

  test('[engine] the same facts pass for an owner, or with nothing to refuse', async () => {
    const oldScoped = [{ key: 'approve', hub_scope: SCOPE, from_key: 'review', to_key: 'done' }];
    expect(await gates.gateHubScopesKept(fakeTx(oldScoped), OWNER, graph([transition({ key: 'approve' })]), 'v-0')).toEqual({ ok: true });
    expect(written.map((w) => w.action)).toEqual(['workflow.hub_scope_changed']);
    expect(await gates.gateHubScopesKept(fakeTx(oldScoped), MEMBER, graph([transition({ key: 'approve' })]), null)).toEqual({ ok: true });
    expect(await gates.gateHubScopeStrict(fakeTx(), OWNER, graph([transition({ key: 'a', hubScope: SCOPE }), transition({ key: 'b' })]))).toEqual({ ok: true });
    expect(written.map((w) => w.action)).toEqual(['workflow.hub_scope_changed', 'workflow.hub_scope_bypass']);
    expect(await gates.gateLedgerPost(fakeTx(), MEMBER, graph([transition({})]), true)).toEqual({ ok: true });
    expect(await gates.gateValidation(fakeTx(), MEMBER, 'v-1', { reportInTx: async () => ({ problems: [{ level: 'warning', code: 'w', message: 'm', path: 'p' }] }) } as never)).toEqual({ ok: true });
  });

  test('[engine] a refused hub scope bypass is audited in its own transaction, then reported as ok:false', async () => {
    const r = await gates.gateHubScopeStrict(fakeTx(), MEMBER, graph([transition({ key: 'a', hubScope: SCOPE }), transition({ key: 'b' })]));
    expect(r.ok).toBe(false);
    expect(db.withTenant).toHaveBeenCalledTimes(1);
    expect(written).toEqual([expect.objectContaining({ action: 'workflow.hub_scope_bypass', data: expect.objectContaining({ outcome: 'refused' }) })]);
  });

  test('[engine] gateError rebuilds the exact errors publish throws', () => {
    const e = (code: string, details: Record<string, unknown>): PlatformError => gateError({ ok: false, code, details } as never);
    expect(e('validation', { problems: [{ level: 'error', code: 'x', message: 'Bad graph', path: 'p' }] })).toMatchObject({ code: 'invalid_definition', message: 'Bad graph' });
    expect(e('hub_scope', { transitions: ['approve'] })).toMatchObject({ code: 'not_grantable', details: { transitions: ['approve'] } });
    expect(e('hub_scope_bypass', { reason: 'hub_scope_bypass', transitions: [{ key: 'b', via: 'unscoped_duplicate' }] })).toMatchObject({ code: 'not_grantable', details: { reason: 'hub_scope_bypass' } });
    expect(e('ledger_post', { permission: 'ledger_post' })).toMatchObject({ code: 'missing_permission', message: 'Missing permission ledger_post', details: { permission: 'ledger_post' } });
    expect(e('read_as', {})).toMatchObject({ code: 'conflict', message: 'The workflow changed while it was being published; try again' });
  });
});
