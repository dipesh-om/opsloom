import { PlatformSignalDTOSchema } from '@wb/types';
import { computeSignals, healthStatus, type SignalInput } from './signals';

const empty: SignalInput = { primary: 'ok', replicasOut: 0, pausedWorkspaces: 0, deadLastHour: 0, cronFailed: 0, dbRoleDrift: 0, configDrift: 0, breakGlassActive: 0, purgePending: 0 };

describe('[platform-admin] signals', () => {
  test('queue paused: warning with a link to /jobs', () => {
    expect(computeSignals({ ...empty, pausedWorkspaces: 2 })).toContainEqual(
      expect.objectContaining({ key: 'queue_paused', severity: 'warning', count: 2, link: '/jobs' }),
    );
  });

  test('replica out of rotation: warning and a degraded status; primary down: status down', () => {
    const replica = { ...empty, replicasOut: 1 };
    expect(computeSignals(replica)).toContainEqual(expect.objectContaining({ key: 'replica_out', severity: 'warning', count: 1 }));
    expect(healthStatus(replica)).toBe('degraded');
    expect(healthStatus({ ...empty, primary: 'down' })).toBe('down');
  });

  test('dead jobs, failed cron, break-glass and pending purge each map to their own signal', () => {
    const keys = computeSignals({ ...empty, deadLastHour: 3, cronFailed: 1, dbRoleDrift: 5, configDrift: 6, breakGlassActive: 2, purgePending: 4 }).map((s) => [s.key, s.severity, s.count]);
    expect(keys).toEqual(
      expect.arrayContaining([
        ['dead_jobs', 'warning', 3],
        ['cron_failed', 'warning', 1],
        ['db_role_drift', 'warning', 5],
        ['config_drift', 'warning', 6],
        ['break_glass_active', 'info', 2],
        ['purge_pending', 'info', 4],
      ]),
    );
  });

  test('info signals alone leave the status ok', () => {
    expect(healthStatus({ ...empty, breakGlassActive: 1, purgePending: 1 })).toBe('ok');
  });

  test('no signals on a healthy input', () => {
    expect(computeSignals(empty)).toEqual([]);
    expect(healthStatus(empty)).toBe('ok');
  });

  test('every signal parses as a PlatformSignalDTO and carries no workspace identity', () => {
    const all = computeSignals({ ...empty, replicasOut: 1, pausedWorkspaces: 1, deadLastHour: 1, cronFailed: 1, dbRoleDrift: 1, configDrift: 1, breakGlassActive: 1, purgePending: 1 });
    expect(all).toHaveLength(8);
    for (const s of all) {
      expect(PlatformSignalDTOSchema.parse(s)).toEqual(s);
      expect(Object.keys(s).sort()).toEqual(['count', 'key', 'link', 'message', 'severity']);
    }
  });
});
