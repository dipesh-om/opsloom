import type { PackageModel } from '@wb/config-format';
import type { Selectable } from 'kysely';
import type { Transitions } from '../../../db/schema.generated';
import { docToRows, toEmitterDTO, toStateDTOs, toTimerDTO, toTransitionDTO, toVersionDTO, type GraphSnapshot } from '../../engine/engine.service';
import { workflowDoc } from '../apply/appliers/workflow';

/** The ids a desired package's keys stand for: the workspace's own, and the ones an apply reserves for what it creates. A key missing here points at the id no row has. */
export interface ShadowLookups {
  formIds: Map<string, string>;
  functions: Map<string, string>;
  tables: Map<string, string>;
}

/**
 * The graph a desired package would publish for one workflow, built from the package alone: no database, no write.
 * `version` is the same shape `GraphRepo.load` returns (ids are synthetic: `s:<key>`, `t:<key>`; version numbers, publish stamps and the binding are not
 * part of a package and stay blank); `transitions` is the row of each transition by key, the shape `evaluateSample` takes.
 */
export interface ShadowGraph {
  version: GraphSnapshot;
  transitions: Map<string, Selectable<Transitions>>;
}

/** `undefined` when the package holds no such workflow, or its files do not fit the export document. */
export function shadowSnapshot(desired: PackageModel, workflowKey: string, lookups: ShadowLookups): ShadowGraph | undefined {
  const doc = workflowDoc(desired.workflows[workflowKey]);
  if (doc === undefined) return undefined;
  const rows = docToRows(doc, lookups.formIds, { functions: lookups.functions, tables: lookups.tables });
  const stateKeys = new Map(rows.states.map((s) => [s.id, s.key]));
  const transitionKeys = new Map(rows.transitions.map((t) => [t.id, t.key]));
  return {
    version: {
      workflow: {
        id: '',
        key: doc.workflow.key,
        name: doc.workflow.name,
        description: doc.workflow.description ?? null,
        publishedVersionId: null,
        draftVersionId: null,
        tableId: null,
        statusColumnId: null,
        statusColumnLabel: null,
        archivedAt: null,
      },
      version: toVersionDTO(rows.version),
      states: toStateDTOs(rows.states),
      transitions: rows.transitions.map((t) => toTransitionDTO(t, (id) => (id ? (stateKeys.get(id) ?? '') : ''))),
      emitters: rows.emitters.map((e) => toEmitterDTO(e, stateKeys, transitionKeys)),
      timers: rows.timers.map(toTimerDTO),
      binding: null,
    },
    transitions: new Map(rows.transitions.map((t) => [t.key, t])),
  };
}
