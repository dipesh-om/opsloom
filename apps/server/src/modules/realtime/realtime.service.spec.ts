import { Logger } from '@nestjs/common';
import type { RealtimeAccess } from './realtime.access';
import type { RealtimeGateway } from './realtime.gateway';
import { RealtimeService } from './realtime.service';

// RealtimeService emits id-only payloads to the topic's socket.io room and never fails its caller.

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';

describe('[platform] RealtimeService', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const gatewayWith = (emit: jest.Mock) => {
    const to = jest.fn(() => ({ emit }));
    return { gateway: { server: { to } } as unknown as RealtimeGateway, to };
  };

  // (Rev 7 H3, Task 13h) every method has a trailing optional lsn, passed straight through to the payload.
  test.each([
    ['notifyRowChanged', (rt: RealtimeService) => rt.notifyRowChanged(WS, 'T', 'R', 'updated', '0/1'), `ws:${WS}:table:T`, 'row_changed', { table_id: 'T', row_id: 'R', op: 'updated', lsn: '0/1' }],
    ['notifyUser', (rt: RealtimeService) => rt.notifyUser(WS, 'U', 'N'), 'user:U', 'notification', { id: 'N', lsn: null }],
    ['notifyRun', (rt: RealtimeService) => rt.notifyRun(WS, 'RUN'), `ws:${WS}:runs`, 'run_changed', { run_id: 'RUN', lsn: null }],
    ['notifyJob', (rt: RealtimeService) => rt.notifyJob(WS, 'JOB', '0/1A2B3C4'), `ws:${WS}:runs`, 'job_changed', { job_id: 'JOB', lsn: '0/1A2B3C4' }],
    ['notifyInflowRun', (rt: RealtimeService) => rt.notifyInflowRun(WS, 'IR'), `ws:${WS}:inflow`, 'inflow_run_changed', { run_id: 'IR', lsn: null }],
  ])('%s emits one id-only payload to the topic room', async (_n, call, topic, event, payload) => {
    const emit = jest.fn();
    const { gateway, to } = gatewayWith(emit);
    await call(new RealtimeService(gateway));
    expect(to).toHaveBeenCalledWith(topic);
    expect(emit).toHaveBeenCalledWith(event, { ...payload, topic });
  });

  test('notifyUser sends only to an active member of the workspace', async () => {
    const emit = jest.fn();
    const { gateway } = gatewayWith(emit);
    const isActiveMember = jest.fn(async () => false);
    const rt = new RealtimeService(gateway, { isActiveMember } as unknown as RealtimeAccess);
    await rt.notifyUser(WS, 'U', 'N');
    expect(isActiveMember).toHaveBeenCalledWith(WS, 'U');
    expect(emit).not.toHaveBeenCalled();
    isActiveMember.mockResolvedValue(true);
    await rt.notifyUser(WS, 'U', 'N');
    expect(emit).toHaveBeenCalledWith('notification', { id: 'N', lsn: null, topic: 'user:U' });
    isActiveMember.mockRejectedValue(new Error('db down'));
    await expect(rt.notifyUser(WS, 'U', 'N2')).resolves.toBeUndefined();
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test('an emit failure, or a gateway that is not up, is logged and swallowed', async () => {
    const boom = jest.fn(() => {
      throw new Error('redis down');
    });
    const { gateway } = gatewayWith(boom);
    await expect(new RealtimeService(gateway).notifyJob(WS, 'JOB')).resolves.toBeUndefined();
    await expect(new RealtimeService(undefined).notifyJob(WS, 'JOB')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toMatchObject({ workspace_id: WS, event: 'job_changed', topic: `ws:${WS}:runs` });
  });
});
