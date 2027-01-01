import type { Change, ObjectKind } from '@wb/config-format';
import { accessTestApplier } from './appliers/access-test';
import { attributeApplier } from './appliers/attribute';
import { columnApplier } from './appliers/column';
import { connectorApplier, operationApplier } from './appliers/connector';
import { formApplier } from './appliers/form';
import { functionApplier } from './appliers/function';
import { inflowApplier } from './appliers/inflow';
import { moduleApplier } from './appliers/module';
import { reportApplier } from './appliers/report';
import { rowsApplier } from './appliers/rows';
import { roleApplier } from './appliers/role';
import { ruleApplier } from './appliers/rule';
import { settingsApplier } from './appliers/settings';
import { tableAccessApplier } from './appliers/table-access';
import { tableApplier } from './appliers/table';
import { viewApplier } from './appliers/view';
import { workflowApplier } from './appliers/workflow';
import type { KindApplier } from './kind-applier';

/**
 * The kinds this slice applies. A workflow's states and transitions are part of its change, never changes of their own (the diff holds no `state` or
 * `transition` change: a rename of one is a marker field of the workflow).
 */
export const SUPPORTED_KINDS: readonly ObjectKind[] = ['settings', 'module', 'attribute', 'role', 'table', 'column', 'tableAccess', 'view', 'accessTest', 'function', 'rule', 'form', 'workflow', 'report', 'state', 'transition', 'connector', 'operation', 'inflow', 'rows'];

/**
 * The kinds nothing applies yet, and the slice of the plan that will: an apply with a change of one of these is refused whole (nothing
 * written), naming the kind only. `environment` is not applied at all (an environment file is per environment, never part of an apply).
 */
export const UNSUPPORTED_KINDS: Record<string, string> = {
  environment: 'never',
};

const APPLIERS: readonly KindApplier[] = [settingsApplier, moduleApplier, attributeApplier, roleApplier, tableApplier, columnApplier, tableAccessApplier, viewApplier, accessTestApplier, functionApplier, ruleApplier, formApplier, workflowApplier, reportApplier, connectorApplier, operationApplier, inflowApplier, rowsApplier];

const byKind = new Map<ObjectKind, KindApplier>(APPLIERS.map((a) => [a.kind, a]));

/** A `rows` change that moves no row (an empty rows file) has nothing to apply. */
const movesNothing = (c: Change): boolean => c.kind === 'rows' && c.rows !== undefined && c.rows.added.length + c.rows.changed.length + c.rows.removed.length === 0;

export const REGISTRY = {
  get(kind: ObjectKind): KindApplier | undefined {
    return byKind.get(kind);
  },
  /** The unsupported kinds among `changes`, each once, sorted. Kinds only: no key, no value. */
  refusal(changes: readonly Change[]): ObjectKind[] {
    const kinds = new Set<ObjectKind>();
    for (const c of changes) if (Object.hasOwn(UNSUPPORTED_KINDS, c.kind) && !movesNothing(c)) kinds.add(c.kind);
    return [...kinds].sort();
  },
};
