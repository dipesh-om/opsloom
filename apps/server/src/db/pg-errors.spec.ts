import { runWithRequestContext, type RequestContext } from '../common/request-context';
import { mapPgError } from './pg-errors';

describe('[platform] Postgres error mapping', () => {
  test.each([
    ['PT409', 'workspace_immutable', 'workspace_immutable'],
    ['23505', 'dup', 'duplicate_key'],
    ['23503', 'fk', 'reference_missing'],
    ['57014', 'cancel', 'statement_timeout'],
    ['WB001', 'schema_changed', 'schema_changed'],
  ])('SQLSTATE %s maps', (code, message, expected) => expect(mapPgError({ code, message }).code).toBe(expected));
  test('2BP01 naming a report object is a 409 and never exposes the message; any other 2BP01 stays internal', () => {
    const e = mapPgError({ code: '2BP01', message: 'secret detail', detail: 'materialized view r_fleet depends on column c_ab of table t_x' });
    expect([e.code, e.status, e.message]).toEqual(['in_use_by_report', 409, 'A report still reads this object']);
    expect(mapPgError({ code: '2BP01', message: 'x', detail: 'constraint fk_a on table b depends on table c' }).code).toBe('internal');
    expect(mapPgError({ code: '2BP01', message: 'x' }).code).toBe('internal');
  });

  test('42501 platform_forbidden (a private.platform_assert rank refusal) is a 403 missing_permission, not a 500', () => {
    const e = mapPgError({ code: '42501', message: 'platform_forbidden' });
    expect(e.code).toBe('missing_permission');
    expect(e.status).toBe(403);
  });
  test('any other 42501 stays internal (the raw message is never exposed)', () =>
    expect(mapPgError({ code: '42501', message: 'permission denied for table x' }).code).toBe('internal'));

  describe('25006 read_only_sql_transaction', () => {
    const rc = (breakGlass: boolean): RequestContext =>
      ({
        requestId: 'r',
        actor: { kind: 'user', userId: 'u', roles: [], attributes: {}, ...(breakGlass ? { breakGlass: { grantId: 'g', expiresAt: 'x', includeHidden: false, includeHiddenState: 'none' } } : {}) },
      }) as unknown as RequestContext;
    test('a break-glass actor gets 403 break_glass_read_only', () => {
      const e = runWithRequestContext(rc(true), () => mapPgError({ code: '25006', message: 'cannot execute INSERT in a read-only transaction' }));
      expect([e.code, e.status]).toEqual(['break_glass_read_only', 403]);
    });
    test('any other actor, or no request context, stays internal', () => {
      expect(runWithRequestContext(rc(false), () => mapPgError({ code: '25006', message: 'x' })).code).toBe('internal');
      expect(mapPgError({ code: '25006', message: 'x' }).code).toBe('internal');
    });
  });
  test('WB001 is a 409, WB002 stays internal', () => {
    expect(mapPgError({ code: 'WB001' }).status).toBe(409);
    expect(mapPgError({ code: 'WB002' }).code).toBe('internal');
  });

  test('SP-CB-07 owner delete: 22023 confirmation_mismatch is a 422, PT409 runs_active / workspace_not_active are 409 conflicts with a reason', () => {
    const m = mapPgError({ code: '22023', message: 'confirmation_mismatch' });
    expect([m.code, m.status]).toEqual(['confirmation_mismatch', 422]);
    for (const reason of ['runs_active', 'workspace_not_active']) {
      const c = mapPgError({ code: 'PT409', message: reason });
      expect([c.code, c.status, c.details]).toEqual(['conflict', 409, { reason }]);
    }
    expect(mapPgError({ code: '22023', message: 'something else' }).code).toBe('internal');
  });
});
