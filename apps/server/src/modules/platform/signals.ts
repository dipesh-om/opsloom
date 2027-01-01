import type { PlatformSignalDTO, SystemHealthDTO } from '@wb/types';

/** Everything `computeSignals` needs: counts only, never a workspace id, name or payload. */
export interface SignalInput {
  primary: 'ok' | 'down';
  /** Replicas currently out of rotation. */
  replicasOut: number;
  /** Workspaces whose sampled queue depth is above the pause threshold (sum over the queues). */
  pausedWorkspaces: number;
  /** Jobs that died in the last hour. */
  deadLastHour: number;
  /** `wb_*` cron jobs whose last run failed. */
  cronFailed: number;
  /** Workspaces whose last database role check found drift, a missing role or an error. */
  dbRoleDrift: number;
  /** Locked workspaces whose last config drift check found an object edited outside a deploy. */
  configDrift: number;
  /** Live break-glass grants. */
  breakGlassActive: number;
  /** Workspaces in `deleting`, waiting for their purge. */
  purgePending: number;
}

/** The in-app equivalent of the Prometheus rules (D6): one signal per condition that holds, none on a healthy system. */
export function computeSignals(i: SignalInput): PlatformSignalDTO[] {
  const out: PlatformSignalDTO[] = [];
  if (i.pausedWorkspaces > 0)
    out.push({ key: 'queue_paused', severity: 'warning', count: i.pausedWorkspaces, link: '/jobs', message: `${i.pausedWorkspaces} workspace(s) have their producers paused by queue backpressure` });
  if (i.deadLastHour > 0) out.push({ key: 'dead_jobs', severity: 'warning', count: i.deadLastHour, link: '/jobs?status=dead', message: `${i.deadLastHour} job(s) died in the last hour` });
  if (i.replicasOut > 0) out.push({ key: 'replica_out', severity: 'warning', count: i.replicasOut, link: '/system', message: `${i.replicasOut} read replica(s) are out of rotation` });
  if (i.cronFailed > 0) out.push({ key: 'cron_failed', severity: 'warning', count: i.cronFailed, link: '/system', message: `${i.cronFailed} scheduled job(s) failed on their last run` });
  if (i.dbRoleDrift > 0)
    out.push({ key: 'db_role_drift', severity: 'warning', count: i.dbRoleDrift, link: '/db-roles?status=unhealthy', message: `${i.dbRoleDrift} workspace(s) have a drifted or missing database role` });
  if (i.configDrift > 0)
    out.push({ key: 'config_drift', severity: 'warning', count: i.configDrift, link: '/workspaces', message: `${i.configDrift} locked workspace(s) were edited outside a deploy` });
  if (i.breakGlassActive > 0)
    out.push({ key: 'break_glass_active', severity: 'info', count: i.breakGlassActive, link: '/access-grants', message: `${i.breakGlassActive} break-glass grant(s) are active` });
  if (i.purgePending > 0)
    out.push({ key: 'purge_pending', severity: 'info', count: i.purgePending, link: '/workspaces?status=deleting', message: `${i.purgePending} workspace(s) are waiting to be purged` });
  return out;
}

/** `down` when the primary does not answer; `degraded` while any warning or critical signal holds; else `ok`. */
export function healthStatus(i: SignalInput): SystemHealthDTO['status'] {
  if (i.primary === 'down') return 'down';
  return computeSignals(i).some((s) => s.severity !== 'info') ? 'degraded' : 'ok';
}
