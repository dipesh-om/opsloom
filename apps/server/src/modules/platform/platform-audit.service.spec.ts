import { toAuditRow } from './platform-audit.service';

describe('[platform-admin] platform audit (unit)', () => {
  test('data is scrubbed with scrubAuditData', () =>
    expect(toAuditRow({ action: 'a', targetType: 't', data: { token: 't', ok: 1, nested: { password: 'p', keep: 2 } } }).data).toEqual({ ok: 1, nested: { keep: 2 } }));
  test('defaults: no target id, no workspace, empty data', () =>
    expect(toAuditRow({ action: 'a', targetType: 't' })).toMatchObject({ targetId: null, workspaceId: null, reason: null, data: {}, coalesceKey: null }));
  test('a supplied bucket or count key never reaches the helper (it builds its own)', () =>
    expect(toAuditRow({ action: 'a', targetType: 't', data: { bucket: 'x', count: 9, ok: 1 } }).data).toEqual({ ok: 1 }));
});
