import { z } from 'zod';

// Internal module: the run summary and emitter enums of §5 engine.ts. They live here (and engine.ts re-exports them)
// so that pipeline.ts (TransitionResult, PostAction) can use them without an import cycle through engine.ts.

export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export const RunStatusEnum = z.enum(['running', 'completed', 'failed', 'cancelled']);

/** §4 request context; used by RunHistoryEntryDTO. The server's Actor reuses this union. */
export type ActorKind = 'user' | 'workflow' | 'inflow' | 'system';
export const ActorKindEnum = z.enum(['user', 'workflow', 'inflow', 'system']);

export const StateRefSchema = z.object({ key: z.string(), name: z.string() });

export const RunSummaryDTOSchema = z.object({
  id: z.string(),
  runNo: z.number(),
  workflowId: z.string(),
  workflowName: z.string(),
  status: RunStatusEnum,
  state: StateRefSchema.nullable(),
  tableId: z.string().nullable(),
  rowId: z.string().nullable(),
  statusColumnId: z.string().nullable(),
  startedBy: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type RunSummaryDTO = z.infer<typeof RunSummaryDTOSchema>;

// Also here to avoid the engine.ts ↔ pipeline.ts cycle (PostAction uses them); engine.ts re-exports them.
export type EmitOn = 'state_enter' | 'state_exit' | 'transition' | 'run_completed' | 'run_failed';
export const EmitOnEnum = z.enum(['state_enter', 'state_exit', 'transition', 'run_completed', 'run_failed']);
export type EmitterTarget = 'event' | 'invoker' | 'webhook' | 'notify' | 'create_row' | 'update_row' | 'connector';
export const EmitterTargetEnum = z.enum(['event', 'invoker', 'webhook', 'notify', 'create_row', 'update_row', 'connector']);
