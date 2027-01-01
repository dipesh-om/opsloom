import type { PackageModel, WorkflowBundle } from '@wb/config-format';
import { isDeepStrictEqual } from 'node:util';

type Binding = WorkflowBundle['workflow']['bindings'][number];
type Grant = WorkflowBundle['workflow']['access']['grants'][number];
type Lock = WorkflowBundle['workflow']['stateLocks'][number];
type Invoker = WorkflowBundle['workflow']['invokers'][number];
type Sample = WorkflowBundle['samples'][string];

/** What the package does to a keyed set (the invokers or the samples of a workflow): the ones it adds, the ones it changes (the desired state of each), the keys it removes. */
export interface KeyedParts<T> { add: T[]; change: T[]; remove: string[] }

/**
 * What of a workflow the package holds beside its graph: the table binding, the role grants and the state locks, compared with what the
 * workspace holds (`current`; nothing for a workflow that is new). `removed` names what the package drops of them: a binding is never taken away by an
 * apply; a grant (by role key), a lock (as the file names it) and an invoker or a sample (by key) are, when they are the simple, safe removals.
 */
export interface WorkflowParts {
  binding: boolean;
  grants: Grant[];
  locks: Lock[];
  /** The transitions whose hub scope the package sets or changes (SP-CB-06). */
  hub: string[];
  removed: { binding: boolean; grants: boolean; locks: boolean; hub: boolean };
  removedGrants: string[];
  removedLocks: Lock[];
  invokers: KeyedParts<Invoker>;
  samples: KeyedParts<Sample>;
}

/** The server's `copyHidden` mark is not part of a package: dropped from both sides of a diff. */
const withoutMark = (c: Invoker['config']): Invoker['config'] => {
  if (c === null || typeof c !== 'object' || Array.isArray(c) || !('copyHidden' in c)) return c;
  const { copyHidden: _m, ...rest } = c as Record<string, unknown>;
  void _m;
  return rest as Invoker['config'];
};

/** An invoker as the apply reads it and the export writes it: an absent `enabled` is on, an absent mapping or transition or table is none. */
export const normInvoker = (i: Invoker): Invoker => ({ ...i, config: withoutMark(i.config), enabled: i.enabled ?? true, inputMapping: i.inputMapping ?? undefined, signalTransition: i.signalTransition ?? null, table: i.table ?? null }) as Invoker;

/** A sample as compared: the actor with its defaults, `undefined` fields dropped. */
export const normSample = (x: Sample): unknown => JSON.parse(JSON.stringify({ ...x, actor: { ...x.actor, roles: x.actor.roles ?? [], attributes: x.actor.attributes ?? {} } }));

function keyed<T extends { key: string }>(cur: readonly T[], des: readonly T[], norm: (x: T) => unknown): KeyedParts<T> {
  const curM = new Map(cur.map((x) => [x.key, x]));
  const desK = new Set(des.map((x) => x.key));
  return {
    add: des.filter((x) => !curM.has(x.key)),
    change: des.filter((x) => curM.has(x.key) && !isDeepStrictEqual(norm(curM.get(x.key)!), norm(x))),
    remove: [...curM.keys()].filter((k) => !desK.has(k)).sort(),
  };
}

/** A binding as applyBinding reads it and the export writes it: an absent start check, effect list or condition is the empty one. */
const normBinding = (b: Binding): Binding =>
  ({ ...b, startCondition: b.startCondition ?? null, startChecks: b.startChecks ?? [], startEffects: b.startEffects ?? [] }) as Binding;

const lockKey = (l: Lock): string => `${l.state}\u0000${l.column}`;

/** The hub scope of each transition of a workflow, by key (absent: none). */
function workflowTransitions(model: PackageModel, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(model.workflows[key]?.transitions ?? {}).map(([k, t]) => [k, (t as { hubScope?: unknown }).hubScope ?? null]));
}

export function workflowParts(current: PackageModel, desired: PackageModel, key: string): WorkflowParts {
  const cur = current.workflows[key]?.workflow;
  const des = desired.workflows[key]?.workflow;
  const curB = cur?.bindings ?? [];
  const desB = des?.bindings ?? [];
  const curG = new Map((cur?.access.grants ?? []).map((g) => [g.role, g]));
  const desG = new Map((des?.access.grants ?? []).map((g) => [g.role, g]));
  const curL = new Map((cur?.stateLocks ?? []).map((l) => [lockKey(l), l]));
  const desL = new Map((des?.stateLocks ?? []).map((l) => [lockKey(l), l]));
  const curT = cur ? workflowTransitions(current, key) : {};
  const desT = workflowTransitions(desired, key);
  return {
    binding: !isDeepStrictEqual(curB.map(normBinding), desB.map(normBinding)),
    grants: [...desG.values()].filter((g) => !isDeepStrictEqual(curG.get(g.role), g)),
    locks: [...desL.values()].filter((l) => !isDeepStrictEqual(curL.get(lockKey(l)), l)),
    hub: Object.keys(desT).filter((k) => desT[k] != null && !isDeepStrictEqual(curT[k] ?? null, desT[k])).sort(),
    removed: {
      hub: Object.keys(curT).some((k) => curT[k] != null && desT[k] == null),
      binding: curB.length > 0 && desB.length === 0,
      grants: [...curG.keys()].some((r) => !desG.has(r)),
      locks: [...curL.keys()].some((k) => !desL.has(k)),
    },
    removedGrants: [...curG.keys()].filter((r) => !desG.has(r)).sort(),
    removedLocks: [...curL.entries()].filter(([k]) => !desL.has(k)).map(([, l]) => l),
    invokers: keyed(cur?.invokers ?? [], des?.invokers ?? [], normInvoker),
    samples: keyed(Object.values(current.workflows[key]?.samples ?? {}), Object.values(desired.workflows[key]?.samples ?? {}), normSample),
  };
}

/** Whether the start effects of the binding of the workflow post to the ledger. */
export const bindingPostsToLedger = (b: Binding | undefined): boolean => (b?.startEffects ?? []).some((e) => (e as { kind?: unknown }).kind === 'ledger_post');
