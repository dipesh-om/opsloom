import type { WorkflowDTO, WorkflowGraphDTO, WorkflowSummaryDTO, WorkflowVersionDTO } from '@wb/types';

// What a workflow member WITHOUT design rights may read (GET /v1/workflow-versions/:id and GET /v1/workflows/:id). The
// shapes stay valid DTOs (builder and ops views keep working: states, transitions, keys, names, access and bindings
// are unchanged) but the sensitive definition is emptied: check expressions, pre-calls and transforms (connector and
// integration config), mappings, commit effects, emitters (webhook targets and URLs), signal URLs and start checks/effects.

function redactVersion(v: WorkflowVersionDTO): WorkflowVersionDTO {
  const { startChecks: _checks, startEffects: _effects, ...rest } = v;
  return rest;
}

/** A non-designer never learns that a draft exists. */
function redactSummary<T extends WorkflowSummaryDTO>(s: T): T {
  return { ...s, draftVersionId: null };
}

export function redactWorkflow(w: WorkflowDTO): WorkflowDTO {
  return { ...redactSummary(w), versions: w.versions.filter((v) => v.status !== 'draft').map(redactVersion) };
}

export function redactGraph(g: WorkflowGraphDTO): WorkflowGraphDTO {
  return {
    ...g,
    workflow: redactSummary(g.workflow),
    version: redactVersion(g.version),
    binding: g.binding && { ...g.binding, startCondition: null, startChecks: [], startEffects: [] },
    states: g.states.map((s) => ({ ...s, signalUrl: null })),
    transitions: g.transitions.map((t) => ({
      ...t,
      checks: [],
      preCalls: [],
      transforms: [],
      mappings: {},
      onPrecheckFailure: null,
      commitEffects: [],
      condition: null,
      hubScope: null,
      fourEyes: null,
      allowedRoles: [],
      escalationRoles: [],
    })),
    timers: g.timers.map((tm) => ({ ...tm, roles: [] })),
    emitters: [],
  };
}
