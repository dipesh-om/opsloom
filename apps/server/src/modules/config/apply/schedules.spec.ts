import type { PackageModel } from '@wb/config-format';
import { gateSchedules, withSentSchedules } from './schedules';

const inv = (key: string, over: Record<string, unknown> = {}): unknown => ({ key, kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *' }, enabled: true, ...over });
const model = (over: { invokers?: unknown[]; syncs?: Record<string, { trigger: string; enabled: boolean }>; env?: Record<string, unknown> } = {}): PackageModel =>
  ({
    workflows: { car_handover: { workflow: { invokers: over.invokers ?? [] }, transitions: {}, samples: {} } },
    inflows: Object.fromEntries(Object.entries(over.syncs ?? {}).map(([k, v]) => [k, { sync: { key: k, ...v } }])),
    environments: over.env ?? {},
  }) as unknown as PackageModel;
const flags = (m: PackageModel): unknown[] => (m.workflows.car_handover!.workflow.invokers as { enabled?: boolean }[]).map((i) => i.enabled);

describe('[platform] schedules of an environment', () => {
  it('production runs every schedule as the package says, whatever the environment file lists', () => {
    const d = model({ invokers: [inv('daily_chase')], syncs: { crm: { trigger: 'schedule', enabled: true } } });
    for (const name of ['prod', 'production', 'Production']) {
      const g = gateSchedules(d, model(), name);
      expect(g.model).toBe(d);
      expect(g.paused).toEqual([]);
    }
  });

  it('pauses a schedule invoker and a schedule sync that a known dev or QA environment does not list, one warning each (a code and a key)', () => {
    const d = model({ invokers: [inv('daily_chase'), inv('hook', { kind: 'webhook' })], syncs: { crm: { trigger: 'schedule', enabled: true }, tel: { trigger: 'webhook', enabled: true } }, env: { qa: { key: 'qa', schedules: [] } } });
    const g = gateSchedules(d, model(), 'qa');
    expect(flags(g.model)).toEqual([false, true]);
    expect(g.model.inflows.crm!.sync.enabled).toBe(false);
    expect(g.model.inflows.tel!.sync.enabled).toBe(true);
    expect(g.paused).toEqual([{ code: 'schedule_paused', key: 'inflow:crm' }, { code: 'schedule_paused', key: 'workflow:car_handover.daily_chase' }]);
    expect(flags(d)).toEqual([true, true]); // the input is not touched
  });

  it('keeps a listed schedule, and one a package already turns off', () => {
    const d = model({ invokers: [inv('daily_chase'), inv('weekly', { enabled: false })], env: { dev: { key: 'dev', schedules: ['workflow: car_handover.daily_chase'] } } });
    const g = gateSchedules(d, model(), 'dev');
    expect(g.model).toBe(d);
    expect(g.paused).toEqual([]);
  });

  it('an entry that names an invoker the workflow does not have lets nothing run: the real schedule is paused (lint names the entry)', () => {
    const d = model({ invokers: [inv('daily_chase')], env: { qa: { key: 'qa', schedules: ['workflow: car_handover.daily_chse'] } } });
    const g = gateSchedules(d, model(), 'qa');
    expect(flags(g.model)).toEqual([false]);
    expect(g.paused).toEqual([{ code: 'schedule_paused', key: 'workflow:car_handover.daily_chase' }]);
  });

  it('an environment that is not production and has no file is not known: starting a schedule there is refused, with the key and a code', () => {
    const d = model({ invokers: [inv('daily_chase')] });
    expect(() => gateSchedules(d, model(), 'staging')).toThrow(expect.objectContaining({ code: 'invalid_config', details: { reason: 'schedule_environment_unknown', schedules: ['workflow:car_handover.daily_chase'] } }));
  });

  it('in an unknown environment a schedule the workspace already runs is left alone, and a package with no schedule is no concern', () => {
    const running = model({ invokers: [inv('daily_chase')] });
    expect(gateSchedules(running, running, 'staging').model).toBe(running);
    expect(gateSchedules(model(), model(), 'staging').paused).toEqual([]);
  });

  it('keeps the prototypes of what it copies (the plan compares with isDeepStrictEqual, which tells a null-prototype object from a plain one)', () => {
    const bare = <T extends object>(o: T): T => Object.assign(Object.create(null) as T, o);
    const d = model({ invokers: [bare(inv('daily_chase') as object)], env: { qa: { key: 'qa', schedules: [] } } });
    d.workflows.car_handover!.workflow = bare(d.workflows.car_handover!.workflow);
    const g = gateSchedules(d, model(), 'qa').model;
    expect(Object.getPrototypeOf(g.workflows.car_handover!.workflow)).toBe(null);
    expect(Object.getPrototypeOf(g.workflows.car_handover!.workflow.invokers![0]!)).toBe(null);
    expect(flags(g)).toEqual([false]);
  });

  it('names of the production environment: prod, production and PROD run as written; anything else (a typo, staging, prod-eu) is not production', () => {
    const d = model({ invokers: [inv('daily_chase')], env: { qa: { key: 'qa', schedules: [] } } });
    for (const name of ['prod', 'production', 'PROD', 'Prod', 'PRODUCTION']) expect(gateSchedules(d, model(), name)).toEqual({ model: d, paused: [] });
    for (const name of ['prd', 'staging', 'prod-eu', 'production2', ' prod', '']) {
      // not production and no file for it: starting the schedule is refused
      expect(() => gateSchedules(d, model(), name)).toThrow(expect.objectContaining({ code: 'invalid_config', details: expect.objectContaining({ reason: 'schedule_environment_unknown' }) }));
    }
  });

  describe('a report refresh schedule is gated like the others (one implementation: the old env overlay is gone)', () => {
    const withReports = (reports: Record<string, string | null>, env: Record<string, unknown> = { qa: { key: 'qa', schedules: [] } }): PackageModel => {
      const d = model({ invokers: [], env });
      (d as unknown as { reports: unknown }).reports = Object.fromEntries(Object.entries(reports).map(([k, schedule]) => [k, { key: k, schedule, refreshOnChange: true }]));
      return d;
    };
    const sched = (m: PackageModel, k: string): unknown => (m as unknown as { reports: Record<string, { schedule: string | null }> }).reports[k]!.schedule;

    it('QA clears the schedule of a report it does not list, with a warning; refresh-on-change and an unscheduled report are untouched', () => {
      const d = withReports({ by_hub: '0 6 * * *', unscheduled: null });
      const g = gateSchedules(d, model(), 'qa');
      expect(sched(g.model, 'by_hub')).toBeNull();
      expect(sched(g.model, 'unscheduled')).toBeNull();
      expect((g.model as unknown as { reports: Record<string, { refreshOnChange: boolean }> }).reports.by_hub!.refreshOnChange).toBe(true);
      expect(g.paused).toEqual([{ code: 'schedule_paused', key: 'report:by_hub' }]);
      expect(sched(d, 'by_hub')).toBe('0 6 * * *'); // the input is not touched
    });

    it('a listed report keeps its schedule; the list is read with spaces around the colon, and a kind is not mixed up with another', () => {
      const d = withReports({ by_hub: '0 6 * * *', by_day: '0 7 * * *' }, { qa: { key: 'qa', schedules: ['  report :  by_hub ', 'inflow: by_day', 'planet: x', 'nonsense'] } });
      const g = gateSchedules(d, model(), 'qa');
      expect(sched(g.model, 'by_hub')).toBe('0 6 * * *');
      expect(sched(g.model, 'by_day')).toBeNull();
    });

    it('production keeps it; an environment with no file leaves it as it is (reports were never refused there)', () => {
      const d = withReports({ by_hub: '0 6 * * *' });
      expect(gateSchedules(d, model(), 'prod').model).toBe(d);
      const g = gateSchedules(d, model(), 'staging');
      expect(g.model).toBe(d);
      expect(g.paused).toEqual([]);
    });

    it('gating twice gives the same result', () => {
      const once = gateSchedules(withReports({ by_hub: '0 6 * * *' }), model(), 'qa').model;
      expect(gateSchedules(once, model(), 'qa').model).toBe(once);
    });
  });
});

describe('[platform] the schedules a request sends with its environment (#956)', () => {
  const run = ['workflow: car_handover.daily_chase'];

  it('a request with no environment file in its files lets the schedules it sends run (what `wb` and a scripted apply send), and pauses the rest', () => {
    const d = model({ invokers: [inv('daily_chase'), inv('weekly')] });
    const g = gateSchedules(withSentSchedules(d, { name: 'dev', schedules: { run } }), model(), 'dev');
    expect(flags(g.model)).toEqual([true, false]);
    expect(g.paused).toEqual([{ code: 'schedule_paused', key: 'workflow:car_handover.weekly' }]);
  });

  it('the environment file of the files wins over the list sent, an empty list sent changes nothing, and the input is not touched', () => {
    const own = model({ invokers: [inv('daily_chase')], env: { dev: { key: 'dev', schedules: [] } } });
    expect(withSentSchedules(own, { name: 'dev', schedules: { run } })).toBe(own);
    const bare = model({ invokers: [inv('daily_chase')] });
    expect(withSentSchedules(bare, { name: 'dev', schedules: { run: [] } })).toBe(bare);
    withSentSchedules(bare, { name: 'dev', schedules: { run } });
    expect(bare.environments).toEqual({});
  });
});
