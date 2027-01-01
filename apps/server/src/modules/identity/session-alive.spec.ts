import type { Env } from '../../config/env';
import { IdentityService, SESSION_ALIVE_TTL_MS } from './identity.service';

const SID = '11111111-2222-4333-8444-555555555555';
const SUB = '66666666-7777-4888-8999-000000000000';

describe('[security] IdentityService.sessionAlive', () => {
  const make = (query: jest.Mock) => {
    const svc = new IdentityService({} as Env);
    jest.spyOn(svc, 'pool').mockResolvedValue({ query } as never);
    return svc;
  };

  test('a live answer is cached for the TTL, then read again', async () => {
    const q = jest.fn(async () => ({ rowCount: 1 }));
    const svc = make(q);
    expect(await svc.sessionAlive(SID, SUB, 1_000)).toBe(true);
    expect(await svc.sessionAlive(SID, SUB, 1_000 + SESSION_ALIVE_TTL_MS - 1)).toBe(true);
    expect(q).toHaveBeenCalledTimes(1);
    expect(await svc.sessionAlive(SID, SUB, 1_000 + SESSION_ALIVE_TTL_MS)).toBe(true);
    expect(q).toHaveBeenCalledTimes(2);
  });

  test('a missing session is false and never cached; forgetSessions drops a cached live one at once', async () => {
    const q = jest.fn(async () => ({ rowCount: 0 }));
    const svc = make(q);
    expect(await svc.sessionAlive(SID, SUB, 1_000)).toBe(false);
    expect(await svc.sessionAlive(SID, SUB, 1_001)).toBe(false);
    expect(q).toHaveBeenCalledTimes(2);
    q.mockResolvedValue({ rowCount: 1 });
    expect(await svc.sessionAlive(SID, SUB, 2_000)).toBe(true);
    svc.forgetSessions([SID]);
    q.mockResolvedValue({ rowCount: 0 });
    expect(await svc.sessionAlive(SID, SUB, 2_001)).toBe(false);
  });

  test('a database error fails closed: 401, never a pass', async () => {
    const svc = make(jest.fn(async () => Promise.reject(new Error('down'))));
    await expect(svc.sessionAlive(SID, SUB)).rejects.toMatchObject({ code: 'unauthenticated' });
  });
});
