import { isDeepStrictEqual } from 'node:util';
import type { Change, PackageModel } from '@wb/config-format';
import type { ApplyWarning, CheckFinding, ResolvedEnvDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { accessCheck } from '../checks/access.check';
import { dataSafetyCheck } from '../checks/data-safety.check';
import { driftCheck } from '../checks/drift.check';
import { inflowMappingCheck } from '../checks/inflow-mapping.check';
import { provisionalCheck } from '../checks/provisional.check';
import { referencesCheck } from '../checks/references.check';
import { schedulesCheck } from '../checks/schedules.check';
import { secretsCheck } from '../checks/secrets.check';
import { stateLockReadsCheck } from '../checks/state-lock-reads.check';
import { webhooksCheck } from '../checks/webhooks.check';
import { SHADOW_CHECKS } from '../shadow/shadow-checks';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';

/** What a plan check reads. Everything is the plan's own read-only snapshot: a check never writes (the transaction is read only, a write fails the plan). */
export interface CheckInput {
  tx: Transaction<DB>;
  /** Runs `fn` in a read-only, read-committed transaction on the primary: the plan's own `tx` is a repeatable-read snapshot, where the schema-version guard of a data table cannot run. For checks that read rows of data tables. */
  reader<T>(fn: (tx: Transaction<DB>) => Promise<T>): Promise<T>;
  ctx: TenantContext;
  /** The plan's clock (schedules are judged against it). */
  now: Date;
  current: PackageModel;
  /** The package as the environment lets it run (what is planned). */
  desired: PackageModel;
  /** The package with its placeholders resolved, before the environment pauses schedules (a paused report has no `schedule` in `desired`). */
  resolved: PackageModel;
  changes: Change[];
  env: ResolvedEnvDTO;
  replay: number;
  /** The schedules the environment pauses (`schedule_paused`, by key). */
  paused: readonly ApplyWarning[];
  /** The newest `minPlatformVersion` the request and the package's manifest name. */
  minPlatformVersion: string;
  /** The version of this server. */
  platformVersion: string;
  /** `open`, or `locked`. */
  configMode: 'open' | 'locked';
  /** An upper bound, in ms, for each shadow check's time and reads (the apply's re-check sets it: it runs under the apply lock). Absent: the checks' own budgets. */
  budgetMs?: number;
}

/** One check of a plan. Findings carry codes, keys and counts only (a value of a field or a row is never in one). Later phases add checks with `ConfigPlanService.register`. */
export interface PlanCheck {
  name: string;
  run(input: CheckInput): Promise<CheckFinding[]>;
}

/** The version of this server that a package's `minPlatformVersion` is compared with (there is no release number elsewhere: this is the config format's platform). */
export const CONFIG_PLATFORM_VERSION = '1.0.0';

const SEMVER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;

/** Whether `have` is older than `want`. A version that is not `major.minor.patch` is never satisfied (fail closed). */
export function platformTooOld(have: string, want: string): boolean {
  const h = SEMVER.exec(have);
  const w = SEMVER.exec(want);
  if (!h || !w) return true;
  for (let i = 1; i <= 3; i++) {
    const d = Number(h[i]) - Number(w[i]);
    if (d !== 0) return d < 0;
  }
  return false;
}

/** The newer of two versions (the unparsable one wins, so it stays unsatisfied). */
export function newerVersion(a: string, b: string): string {
  return platformTooOld(a, b) ? b : a;
}

const platform: PlanCheck = {
  name: 'platform',
  async run(i) {
    if (!platformTooOld(i.platformVersion, i.minPlatformVersion)) return [];
    return [{ check: 'platform', verdict: 'blocks', objectId: 'package', code: 'platform_too_old', message: 'The package needs a newer platform than this server runs', count: 1 }];
  },
};

const schedule: PlanCheck = {
  name: 'schedule',
  async run(i) {
    return i.paused.map((p): CheckFinding => ({ check: 'schedule', verdict: 'warns', objectId: p.key, code: p.code, message: `Left paused by environment ${i.env.name}: it still needs a person to start it` }));
  },
};

type Binding = NonNullable<PackageModel['workflows'][string]['workflow']['bindings']>[number];
const SAME_FIELDS = ['startPolicy', 'restartPolicy', 'startCondition', 'startEffects'] as const;

/** A table binding that is new, or whose start rules changed, starts runs on table events by itself. Mirrors the binding applier, which warns with the same code. */
const binding: PlanCheck = {
  name: 'binding',
  async run(i) {
    const out: CheckFinding[] = [];
    for (const c of i.changes) {
      if (c.kind !== 'workflow' || (c.op !== 'add' && c.op !== 'change')) continue;
      const want: Binding | undefined = i.desired.workflows[c.key]?.workflow.bindings?.[0];
      if (want === undefined) continue;
      const have: Binding | undefined = i.current.workflows[c.key]?.workflow.bindings?.[0];
      const changed = have === undefined || SAME_FIELDS.some((f) => !isDeepStrictEqual(have[f] ?? null, want[f] ?? null));
      if (changed) out.push({ check: 'binding', verdict: 'warns', objectId: c.id, code: 'workflow_binding_autostart', message: 'Runs start on table events by themselves once this is applied' });
    }
    return out;
  },
};

/** The kinds a package holds by file: only these are tracked per object, so only these can be unmanaged. */
const UNMANAGED_KINDS = new Set(['table', 'column', 'view', 'rows', 'form', 'function', 'rule', 'report', 'workflow', 'connector', 'inflow', 'role', 'attribute']);

/**
 * The unmanaged kinds `wb pull --adopt` can bring in: each owns whole files. A column (in its table's file) and an attribute (in `attributes.yaml`) share a file
 * with objects the package already holds, so adopt never writes them (it writes no file that exists): those are added to the files by hand. Keep in step with
 * `ADOPT_KINDS` of the CLI.
 */
const ADOPTABLE = new Set(['table', 'view', 'rows', 'form', 'function', 'rule', 'report', 'workflow', 'connector', 'inflow', 'role']);

/**
 * Objects the workspace holds that the package does not (the plan would remove them) and that no apply ever recorded: nobody under config as code made them,
 * so they are not the package's to remove. A warning in an open workspace, a block in a locked one (`wb pull --adopt` brings most kinds into the files; the message says which).
 */
const unmanaged: PlanCheck = {
  name: 'unmanaged',
  async run(i) {
    const removes = i.changes.filter((c) => c.op === 'remove' && UNMANAGED_KINDS.has(c.kind));
    if (removes.length === 0) return [];
    const known = new Set(
      (await sql<{ object_id: string }>`select object_id from public.config_applied_objects where workspace_id = ${i.ctx.workspaceId}::uuid`.execute(i.tx)).rows.map((r) => r.object_id),
    );
    return removes
      .filter((c) => !known.has(c.id))
      .map((c): CheckFinding => ({ check: 'unmanaged', verdict: i.configMode === 'locked' ? 'blocks' : 'warns', objectId: c.id, code: 'unmanaged', message: ADOPTABLE.has(c.kind) ? 'Found only in the workspace: pull it with --adopt, or it is removed' : 'Found only in the workspace (it lives in a file the package already has, so --adopt does not bring it): add it to the package files by hand, or it is removed' }));
  },
};

export const BUILT_IN_CHECKS: readonly PlanCheck[] = [platform, schedule, binding, unmanaged, dataSafetyCheck, referencesCheck, secretsCheck, driftCheck, schedulesCheck, inflowMappingCheck, webhooksCheck, accessCheck, stateLockReadsCheck, provisionalCheck, ...SHADOW_CHECKS];
