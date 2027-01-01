import type { FormFile, FunctionBundle, PackageModel, RuleBundle, WorkflowBundle } from './model.ts';
import { objectId } from './model.ts';

/** `status` of a file whose object has no published version. */
export const DRAFT_ONLY = 'draft-only' as const;

type Head = { key: string; name: string; description?: string | null };

/**
 * The stand-ins an export writes for an object that has no published version: the header (key, name, description) and an empty body that is valid for
 * its schema. A stub is never applied (see `withoutDraftOnly`), and lint warns `unpublished_object` for it.
 */
export const draftStub = {
  workflow: (h: Head & { correlationPath?: string | null }): WorkflowBundle => ({
    workflow: {
      format: 'wb.workflow',
      formatVersion: 2,
      status: DRAFT_ONLY,
      workflow: { key: h.key, name: h.name, description: h.description ?? null, correlationPath: h.correlationPath ?? null },
      version: { inputSchema: {}, runVariablesSchema: {}, startFormKey: null, startChecks: [], startEffects: [] },
      states: [],
      emitters: [],
      timers: [],
      bindings: [],
      invokers: [],
      access: { grants: [] },
      stateLocks: [],
    },
    transitions: {},
    samples: {},
  }),
  form: (h: Head & { table?: string | null }): FormFile => ({
    key: h.key,
    status: DRAFT_ONLY,
    name: h.name,
    ...(h.description != null ? { description: h.description } : {}),
    ...(h.table != null ? { table: h.table } : {}),
    settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
    sections: [],
    actions: [],
  }),
  function: (h: Head): FunctionBundle => ({
    meta: {
      key: h.key,
      status: DRAFT_ONLY,
      name: h.name,
      ...(h.description != null ? { description: h.description } : {}),
      inputSchema: { type: 'object', properties: {}, 'x-wb-type': 'object' } as never,
      outputSchema: { type: 'object', properties: {}, 'x-wb-type': 'object' } as never,
    },
    code: '',
    tests: { tests: [] },
  }),
  rule: (h: Head): RuleBundle => ({
    rule: {
      key: h.key,
      status: DRAFT_ONLY,
      name: h.name,
      ...(h.description != null ? { description: h.description } : {}),
      kind: 'expression',
      inputs: {},
      params: {},
      output: { type: 'boolean' },
      body: true,
    } as never,
    tests: { tests: [] },
  }),
};

/** The ids (`kind:key`) of the draft-only objects of a model. */
export function draftOnlyIds(m: PackageModel): Set<string> {
  const ids = new Set<string>();
  for (const [k, b] of Object.entries(m.workflows)) if (b.workflow.status === DRAFT_ONLY) ids.add(objectId('workflow', k));
  for (const [k, f] of Object.entries(m.forms)) if (f.status === DRAFT_ONLY) ids.add(objectId('form', k));
  for (const [k, b] of Object.entries(m.functions)) if (b.meta.status === DRAFT_ONLY) ids.add(objectId('function', k));
  for (const [k, b] of Object.entries(m.rules)) if (b.rule.status === DRAFT_ONLY) ids.add(objectId('rule', k));
  return ids;
}

/**
 * The model without its draft-only objects and without the objects of `also` (`kind:key` ids: the draft-only ids of the other side of a comparison, so a
 * stub in the files means "leave the object alone" whatever the workspace holds under that key). The input is not changed.
 */
export function withoutDraftOnly(m: PackageModel, also: ReadonlySet<string> = new Set()): PackageModel {
  const drop = new Set([...draftOnlyIds(m), ...also]);
  const keep = <T>(kind: 'workflow' | 'form' | 'function' | 'rule', bag: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(bag).filter(([k]) => !drop.has(objectId(kind, k))));
  return { ...m, workflows: keep('workflow', m.workflows), forms: keep('form', m.forms), functions: keep('function', m.functions), rules: keep('rule', m.rules) };
}
