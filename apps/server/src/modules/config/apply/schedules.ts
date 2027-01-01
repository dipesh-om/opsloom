import type { PackageModel } from '@wb/config-format';
import type { ApplyWarning } from '@wb/types';
import { PlatformError } from '../../../common/errors';

/** The environments that run what the package says (a schedule runs there unlisted). Anything else is dev or QA, or not known. */
const PRODUCTION = /^(prod|production)$/i;

/** A shallow copy with the same prototype (see `gateSchedules`). */
function copy<T extends object>(o: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(o)) as T, o);
}

/** `workflow: car_handover.daily_chase` / `inflow: crm_leads` / `report: handovers_by_hub` of an environment file's `schedules`, as the set of `workflow:car_handover.daily_chase` / `inflow:crm_leads`. */
function listed(env: PackageModel['environments'][string] | undefined): Set<string> {
  const out = new Set<string>();
  for (const entry of env?.schedules ?? []) {
    const m = /^\s*(workflow|inflow|report)\s*:\s*(\S+)\s*$/.exec(entry);
    if (m) out.add(`${m[1]}:${m[2]}`);
  }
  return out;
}

/**
 * The schedules a request sends with its environment (`environment.schedules.run`, what `wb` reads from `environments/<env>.yaml` and a scripted apply can send)
 * stand for that environment's file when the files carry none: the CLI keeps environment files local, so without this the server never saw the list. The file of
 * the files wins, and an empty list sent is no file (the environment stays unknown, as before). Returns the input itself when nothing is added.
 */
export function withSentSchedules(model: PackageModel, sent: { name: string; schedules: { run: string[] } }): PackageModel {
  if (model.environments[sent.name] !== undefined || sent.schedules.run.length === 0) return model;
  const out = copy(model);
  out.environments = Object.assign(copy(model.environments), { [sent.name]: { key: sent.name, schedules: [...sent.schedules.run] } });
  return out;
}

/**
 * What the environment lets run (open question Q6, answered: in dev and QA a schedule is paused unless the environment file lists it, an existing enabled
 * one that is not listed is paused too, and the apply says so). The desired state is made EFFECTIVE before it is planned: a schedule invoker (`workflow:<wf>.<invoker>`)
 * a schedule-trigger inflow sync (`inflow:<key>`) or a report with a refresh schedule (`report:<key>`) that the package enables but the environment does not run is `enabled: false`, so the plan, the diff, the
 * recorded hashes and a second apply all see the same state (the second apply is a no-op) and a schedule the workspace already runs is paused by the ordinary diff.
 *
 * Production (`prod`, `production`) runs everything the package says. An environment that is not production and has no environment file in the package is not
 * known: it is not guessed at, and a schedule that the apply would START there (new, or enabled now but not yet running) is refused (`schedule_environment_unknown`,
 * a key and a code only); one the workspace already runs is left as it is. A report's refresh schedule is gated the same way (`report:<key>`; paused = `schedule: null`, refresh-on-change stays), but only where the package has an environment file for the environment: with none, a report schedule is left as it is.
 *
 * Returns the model to plan (the input itself when nothing is paused) and one warning per schedule the environment pauses (`schedule_paused`, the key).
 */
export function gateSchedules(desired: PackageModel, current: PackageModel, environment: string): { model: PackageModel; paused: ApplyWarning[] } {
  if (PRODUCTION.test(environment)) return { model: desired, paused: [] };
  const file = desired.environments[environment];
  const runs = listed(file);
  const paused: ApplyWarning[] = [];
  const unknown: string[] = [];
  const pause: { workflow?: [string, number]; inflow?: string; report?: string }[] = [];
  const decide = (id: string, wasRunning: boolean): boolean => {
    if (runs.has(id)) return false;
    if (file === undefined) {
      if (!wasRunning) unknown.push(id);
      return false;
    }
    paused.push({ code: 'schedule_paused', key: id });
    return true;
  };
  for (const [wf, b] of Object.entries(desired.workflows)) {
    (b.workflow.invokers ?? []).forEach((inv, i) => {
      if (inv.kind !== 'schedule' || inv.enabled === false) return;
      const was = current.workflows[wf]?.workflow.invokers?.find((x) => x.key === inv.key);
      if (decide(`workflow:${wf}.${inv.key}`, was !== undefined && was.kind === 'schedule' && was.enabled !== false)) pause.push({ workflow: [wf, i] });
    });
  }
  for (const [k, f] of Object.entries(desired.inflows)) {
    if (f.sync.trigger !== 'schedule' || !f.sync.enabled) continue;
    const was = current.inflows[k]?.sync;
    if (decide(`inflow:${k}`, was !== undefined && was.trigger === 'schedule' && was.enabled)) pause.push({ inflow: k });
  }
  for (const [k, r] of Object.entries(desired.reports ?? {})) {
    // without an environment file the environment is not known, and a report schedule keeps running as before (it is not refused there: reports were never gated)
    if (r.schedule == null || file === undefined) continue;
    if (decide(`report:${k}`, true)) pause.push({ report: k });
  }
  if (unknown.length > 0) {
    throw new PlatformError('invalid_config', 'The environment of this apply is not known, so a schedule cannot be started in it', { reason: 'schedule_environment_unknown', schedules: unknown.sort() });
  }
  if (pause.length === 0) return { model: desired, paused };
  // copy the path to each paused schedule and nothing else, KEEPING the prototypes: the plan compares with `isDeepStrictEqual`, which tells a null-prototype
  // object (what the model is made of) from a plain one (what `structuredClone` would make of it), so a cloned model would differ from the workspace's everywhere
  const model = copy(desired);
  const wfs = copy(desired.workflows);
  const ifs = copy(desired.inflows);
  const rps = copy(desired.reports ?? {});
  model.workflows = wfs;
  model.inflows = ifs;
  if (desired.reports) model.reports = rps;
  for (const p of pause) {
    if (p.workflow) {
      const [key, at] = p.workflow;
      const bundle = copy(wfs[key]!);
      const workflow = copy(bundle.workflow);
      const invokers = [...workflow.invokers!];
      invokers[at] = Object.assign(copy(invokers[at]!), { enabled: false });
      workflow.invokers = invokers;
      bundle.workflow = workflow;
      wfs[key] = bundle;
    }
    if (p.inflow) {
      const bundle = copy(ifs[p.inflow]!);
      bundle.sync = Object.assign(copy(bundle.sync), { enabled: false });
      ifs[p.inflow] = bundle;
    }
    if (p.report) rps[p.report] = Object.assign(copy(rps[p.report]!), { schedule: null });
  }
  return { model, paused: paused.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) };
}
