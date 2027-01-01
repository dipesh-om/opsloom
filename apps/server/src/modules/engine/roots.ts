import type { ActorKind, CellValue, RunStatus } from '@wb/types';

// The root document every engine template, condition and mapping is rendered against (R26).

interface KeyName {
  key: string;
  name: string;
}

export interface RunView {
  id: string;
  runNo: number;
  workflowKey: string;
  state: string | null;
  status: RunStatus;
  context: Record<string, unknown>;
  depth: number;
  correlationKey: string | null;
  startedBy: string | null;
  /** The roles of whoever started the run, as they were at the start (`[]` for an invoker, job or system start). Automatic transitions run as the system, so rules read the starter's roles from here. */
  startedByRoles: string[];
  parentRunId: string | null;
}

export interface ActorView {
  id: string | null;
  kind: ActorKind;
  roles: string[];
  attributes: Record<string, unknown>;
}

export interface EngineRoot {
  row: Record<string, CellValue> | null;
  run: RunView;
  input: Record<string, unknown>;
  actor: ActorView;
  calls: Record<string, unknown>;
  /** Read-only: the instant of the transaction the template runs in (ISO 8601, UTC); the same value throughout one transaction. */
  now: string;
  transition?: KeyName;
  from?: KeyName;
  to?: KeyName;
  payload?: unknown;
  /** (Task 12b) `effects.<key>.id` / `effects.<key>.values.<col>`: what the earlier in-commit effects of the same transition left. Present only while effects run. */
  effects?: Record<string, unknown>;
  /** (Track R Task 56) `transforms.<key>.<field>`: the outputs of the transforms of stage 4b (a function's or a rule's). Present only once they ran. */
  transforms?: Record<string, unknown>;
}

export type RootParts = Pick<EngineRoot, 'run' | 'actor'> & Partial<Omit<EngineRoot, 'run' | 'actor'>>;

/**
 * Assembles an EngineRoot: `row` defaults to null, `input` and `calls` to `{}`, `now` to the current instant (pass the transaction's); the hook keys (`transition`,
 * `from`, `to`, `payload`) are present only when given, so the root serialises without `undefined` members.
 */
export function buildRoot(parts: RootParts): EngineRoot {
  const root: EngineRoot = {
    row: parts.row ?? null,
    run: parts.run,
    input: parts.input ?? {},
    actor: parts.actor,
    calls: parts.calls ?? {},
    now: parts.now ?? new Date().toISOString(),
  };
  if (parts.transition !== undefined) root.transition = parts.transition;
  if (parts.from !== undefined) root.from = parts.from;
  if (parts.to !== undefined) root.to = parts.to;
  if (parts.payload !== undefined) root.payload = parts.payload;
  if (parts.effects !== undefined) root.effects = parts.effects;
  if (parts.transforms !== undefined) root.transforms = parts.transforms;
  return root;
}

/** What an emitter sends when it has no payload mapping: the run context, plus the trigger row when there is one. */
export const defaultPayload = (root: EngineRoot): unknown => (root.row === null ? root.run.context : { ...root.run.context, row: root.row });
