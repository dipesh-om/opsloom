// Workflow -> Access: what a role may do with the workflow, and which transitions deserve a second look. Pure.
import type { SaveChannel } from "./save-queue";
import type { TransitionDTO, WorkflowAccess, WorkflowAccessInput } from "@wb/types";

export type WorkflowRight = "canStart" | "canViewRuns" | "canDesign" | "canPublish";

/** A role without a grant row has no workflow rights. */
export const NO_ACCESS: WorkflowAccessInput = { canStart: false, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false };

/** The PUT body of a role's grant (`WorkflowAccessInput`: the grant without its workflow and role). */
export function grantOf(grants: WorkflowAccess[], roleKey: string): WorkflowAccessInput {
  const g = grants.find((x) => x.roleKey === roleKey);
  return g ? { canStart: g.canStart, startCondition: g.startCondition, canViewRuns: g.canViewRuns, canDesign: g.canDesign, canPublish: g.canPublish } : { ...NO_ACCESS };
}

/** One right changed, the rest kept as they are: turning start off keeps the stored start condition (nothing is lost on a round trip). */
export const withRight = (input: WorkflowAccessInput, right: WorkflowRight, value: boolean): WorkflowAccessInput => ({ ...input, [right]: value });

/** One right changed on the newest grant (the one being saved, else the one that just landed, else the server's): a toggle never builds on a render's older copy. Push the result with the same `server` as its basis. */
export const nextGrant = (channel: Pick<SaveChannel<WorkflowAccessInput>, "newest">, server: WorkflowAccessInput, right: WorkflowRight, value: boolean): WorkflowAccessInput => withRight(channel.newest(server), right, value);

/** Transitions whose reads and writes use the workflow's own access instead of the person's. */
export const readsAsWorkflow = (transitions: TransitionDTO[]): TransitionDTO[] => transitions.filter((t) => t.readAs === "workflow");

/** Who may fire a transition, in a few words (empty roles = any member, the engine's rule). */
export function transitionAudience(t: Pick<TransitionDTO, "allowedRoles" | "condition">): string {
  const who = t.allowedRoles.length === 0 ? "Anyone in the workspace" : t.allowedRoles.join(", ");
  return t.condition ? `${who}, with a condition` : who;
}
