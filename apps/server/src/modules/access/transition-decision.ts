// The one rule behind "may this reader fire this transition on this run" (spec §5.4), as a pure function over loaded facts.
// `WorkflowAccessService.transitionAccess` (the fire path and `available-transitions`) loads the facts for ONE run and calls it;
// the batched check behind My tasks and Recent runs loads them for MANY runs and calls the same function. There is no second copy
// of the rule: the order of the checks and every refusal code live here only.
//
// The function asks for a fact when it reaches the check that needs it (`{need}`) and the caller supplies it and asks again. That keeps
// the lazy order of the single path (a fact is read only once every earlier check has passed; a malformed condition is only reached
// by a reader who got that far) and lets a batch gather one fact for many runs between rounds.
import type { AccessCheck, ErrorCode, JsonLogic } from '@wb/types';
import type { Actor } from '../../common/request-context';
import { evalHubScope, evalScope, scopeActor, type ScopeRoot } from './scope';
import type { RunRef, TransitionRef } from './workflow-access.service';

/** `row.<key>` defaults so a caller-supplied values object needn't carry every `ScopeRoot.row` field. */
export function baseRow(row: Record<string, unknown> | null): ScopeRoot['row'] {
  return { id: '', created_by: null, assignees: [], _status: {}, ...(row ?? {}) };
}

/**
 * `baseRow` with the system fields that name the row's creator set from the stored row, after the caller's values: a
 * column keyed `created_by` (or `id`) can never stand in for them. `createdBy` null = unknown (no stored row, or a row
 * nobody created); `==` with an unknown operand never matches and `!=` is its exact negation, so a condition that must
 * fail closed on an unknown creator guards it: `and [{"!=":[row.created_by,null]}, {"!=":[row.created_by, actor.id]}]`.
 */
export function rowWithCreator(row: Record<string, unknown> | null, id: string | null, createdBy: string | null): ScopeRoot['row'] {
  return { ...baseRow(row), id: id ?? '', created_by: createdBy };
}

/** The facts a decision can ask for, named by the check that needs them. */
export type DecisionFact =
  | 'row' // view/edit scope of the bound row and its creator
  | 'actor' // the actor with the derived lists the condition and hub scope read
  | 'assigned' // an active assignee row for (table, row, status column, reader)
  | 'fourEyes' // the last run_history entry for the named step
  | 'hubEdit'; // the reader can edit a column the hub scope reads

export interface RowFacts {
  viewable: boolean;
  editable: boolean;
  createdBy: string | null;
}

export interface Facts {
  row?: RowFacts;
  actor?: Actor;
  assigned?: boolean;
  /** `null` = no entry for the named step; `{actorId: null}` = a system-performed one. */
  lastFourEyes?: { actorId: string | null } | null;
  hubEdit?: boolean;
}

export interface DecisionInput {
  actor: Actor;
  /** Owner/admin as `memberAuthOf` + `isAdmin` see it (the hub-scope "can edit the scoped column" check skips them). */
  admin: boolean;
  run: RunRef;
  transition: TransitionRef;
  /** The row as the engine sees it (every column), or null for a standalone run. */
  row: Record<string, unknown> | null;
}

export type Step = { done: AccessCheck } | { need: DecisionFact };

const refuse = (code: ErrorCode, message: string): Step => ({ done: { ok: false, code, message } });

/** The role check alone (no row fact needed): `transition_role` when a non-owner holds none of the allowed roles, else null. */
export function roleRefusal(actor: Actor, transition: TransitionRef): AccessCheck | null {
  if (actor.roles.includes('owner')) return null;
  const roles = new Set(actor.roles);
  if (transition.allowedRoles.some((r) => roles.has(r))) return null;
  return { ok: false, code: 'transition_role', message: `You don't hold a role allowed to perform "${transition.key}".` };
}

/** The rules whose derived lists the `actor` fact must carry for this decision (the condition binds non-owners only). */
export function actorRules(i: DecisionInput): (JsonLogic | null)[] {
  const owner = i.actor.roles.includes('owner');
  const rules: (JsonLogic | null)[] = [];
  if (!owner) rules.push(i.transition.condition);
  if (i.transition.hubScope != null) rules.push(i.transition.hubScope as JsonLogic);
  return rules;
}

/**
 * Checks in the spec's order and returns the first failure, or asks for the next fact it needs. See `transitionAccess` for the rules
 * (row edit scope, roles, condition, hub scope, assignee, four-eyes) and the owner / non-user bypasses.
 */
export function decideTransition(i: DecisionInput, f: Facts): Step {
  const { actor, run, transition } = i;
  if (actor.kind !== 'user') return { done: { ok: true } };
  const owner = actor.roles.includes('owner');

  let createdBy: string | null = null;
  if (run.tableId || run.rowId) {
    // Fail safe: a run naming only one of the two is a malformed reference, not a standalone workflow (which names neither).
    if (!run.tableId || !run.rowId) return refuse('not_found', 'Not found');
    if (!f.row) return { need: 'row' };
    if (!f.row.viewable) return refuse('not_found', 'Not found');
    if (!f.row.editable) return refuse('row_scope', 'This row is outside the "edit" scope');
    createdBy = f.row.createdBy;
  }

  if (!owner) {
    const role = roleRefusal(actor, transition);
    if (role) return { done: role };
    if (!f.actor) return { need: 'actor' };
    const root = { row: rowWithCreator(i.row, run.rowId, createdBy), run, input: {}, actor: scopeActor(f.actor) };
    if (!evalScope(transition.condition, root)) return refuse('transition_condition', `The access condition for "${transition.key}" is not met.`);
  }

  // SP-CB-06: the hub scope is its own check, after the row scope and the free-form condition; owner and admin are held to it as well.
  if (transition.hubScope != null) {
    if (!f.actor) return { need: 'actor' };
    const root = { row: baseRow(i.row), run, input: {}, actor: scopeActor(f.actor) };
    if (!evalHubScope(transition.hubScope as JsonLogic, root)) {
      return refuse('transition_hub_scope', `"${transition.key}" is limited by a hub scope that this row or your profile does not meet.`);
    }
    // Fail closed at fire time too: an actor who could edit what the scope reads could lift it first.
    if (run.tableId && !owner && !i.admin) {
      if (f.hubEdit === undefined) return { need: 'hubEdit' };
      if (f.hubEdit) return refuse('transition_hub_scope', `"${transition.key}" is limited by a hub scope, and you can edit the column that scope reads.`);
    }
  }

  if (transition.requireAssignee) {
    if (f.assigned === undefined) return { need: 'assigned' };
    if (!f.assigned) return refuse('not_assignee', 'You are not assigned to this row for this workflow.');
  }

  if (transition.fourEyes) {
    if (f.lastFourEyes === undefined) return { need: 'fourEyes' };
    // Fail closed: no entry for the named step means it has not been performed, so nobody can be "someone else" yet.
    // An entry with a null actor (system-performed) counts as performed by someone else.
    if (f.lastFourEyes === null) {
      return refuse('four_eyes', `You cannot perform "${transition.key}" yet: "${transition.fourEyes.notActorOf}" has not been performed yet.`);
    }
    if (f.lastFourEyes.actorId === actor.userId) {
      return refuse('four_eyes', `You cannot perform "${transition.key}": someone else must have performed "${transition.fourEyes.notActorOf}".`);
    }
  }

  return { done: { ok: true } };
}
