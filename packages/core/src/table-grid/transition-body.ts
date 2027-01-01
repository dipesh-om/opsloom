import type { TransitionRequest } from "@wb/types";

/**
 * The body of a transition request. `expectedVersion` is only sent when there is a record whose version the checks
 * ran against; a standalone run has none, and the key is then omitted (not `undefined`, not `0`).
 */
export function buildTransitionBody(
  input: Record<string, unknown>,
  expectedVersion: number | undefined,
  extra: Partial<TransitionRequest> = {},
): TransitionRequest {
  return { input, ...(expectedVersion === undefined ? {} : { expectedVersion }), ...extra };
}
