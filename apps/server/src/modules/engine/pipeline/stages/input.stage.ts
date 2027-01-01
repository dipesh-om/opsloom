import { type RowValuesInput, validate } from '@wb/types';
import { mergeOptionLabels, OPTION_LABELS_KEY } from '@wb/forms/logic';
import { PlatformError } from '../../../../common/errors';
import { invalidDefinition, writableColumnKeys } from '../../graph-check';
import { formRootOf, type PipelineContext, timed } from '../pipeline-context';
import { isObject } from '../../../../common/is-object';


const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Splits validated input by `transitions.mappings` (`{column}` / `{run: path}`). `declared` is the input contract's field
 * keys (the pinned form's fields, else `input_schema.properties`; none when the transition declares no contract). A
 * field with no mapping goes to the bound table's column of the same key only when the contract DECLARES it and the
 * column is one an input may write (the publish predicate: `writableColumnKeys`); every other key goes to the run
 * context. Explicit `{column}` mappings meet the same writable rule at run time and fail closed (422 `invalid_definition`).
 * The commit stage (Task 12) writes `values.columns` as the engine (`engine_mapped`, past column levels and state locks),
 * so this split is the only thing keeping an undeclared or read-only key out of a column.
 */
export function splitInput(
  p: Pick<PipelineContext, 'transition' | 'table'>,
  input: Record<string, unknown>,
  declared: ReadonlySet<string> = new Set(),
): PipelineContext['values'] {
  const mappings = (isObject(p.transition.mappings) ? p.transition.mappings : {}) as Record<string, { column?: string; run?: string }>;
  const columns: Record<string, unknown> = {};
  const context: Record<string, unknown> = {};
  const writable = p.table ? writableColumnKeys([...p.table.columnsByKey.values()]) : new Set<string>();
  for (const [field, value] of Object.entries(input)) {
    const m = Object.hasOwn(mappings, field) ? mappings[field] : undefined;
    if (m && typeof m.column === 'string') {
      if (!writable.has(m.column)) {
        throw invalidDefinition([{ level: 'error', code: 'unknown_column', message: `'${m.column}' is not a writable column of the bound table`, path: `mappings.${field}` }]);
      }
      columns[m.column] = value;
    } else if (m && typeof m.run === 'string') setPath(context, m.run, value);
    else if (UNSAFE_KEYS.has(field)) continue;
    else if (declared.has(field) && writable.has(field)) columns[field] = value;
    else context[field] = value;
  }
  return { columns: columns as RowValuesInput, context };
}

/** `a.b.c` sets `{a: {b: {c: v}}}` in `target` (dotted paths of `{run: path}` mappings); prototype keys never. */
export function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.replace(/^\$\./, '').replace(/^(run|context)\./, '').split('.').filter((s) => s !== '');
  if (parts.length === 0 || parts.some((k) => k === '__proto__' || k === 'constructor' || k === 'prototype') || parts[0] === OPTION_LABELS_KEY) return;
  let cur = target;
  for (const k of parts.slice(0, -1)) {
    if (!isObject(cur[k])) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

/**
 * Stage 2: the pinned form (`422 invalid_form`, details `{errors}`), else the transition's `input_schema`
 * (`422 type_mismatch`, boundary `transition:<key> input`); then the split by mappings; then the run context the
 * transition would leave, against the version's `run_variables_schema` (`422 type_mismatch`, boundary
 * `workflow:<key> run variables`).
 */
export async function inputStage(p: PipelineContext): Promise<void> {
  await timed(p, 'input', async () => {
    const t = p.transition;
    // `__labels` is the server's label snapshot of API-sourced options: a client never supplies it
    let input = Object.fromEntries(Object.entries(p.request.input).filter(([k]) => k !== OPTION_LABELS_KEY));
    let declared = new Set<string>();
    if (t.form_version_id) {
      const { values, errors, labels } = await p.services.forms.validateSubmission(p.ctx, t.form_version_id, input, formRootOf(p));
      if (Object.keys(errors).length > 0) throw new PlatformError('invalid_form', 'Some fields are invalid', { errors });
      input = values;
      declared = new Set(Object.keys(values));
      const merged = mergeOptionLabels((p.run.context as Record<string, unknown> | null)?.[OPTION_LABELS_KEY], labels, declared);
      if (Object.keys(merged).length > 0) input = { ...values, [OPTION_LABELS_KEY]: merged };
    } else if (isObject(t.input_schema) && Object.keys(t.input_schema).length > 0) {
      const res = validate(t.input_schema as never, input);
      if (!res.ok) {
        throw new PlatformError('type_mismatch', res.issues[0]?.message ?? 'The input does not match the transition input schema', {
          boundary: `transition:${t.key} input`,
          issues: res.issues,
        });
      }
      declared = new Set(Object.keys((t.input_schema as { properties?: Record<string, unknown> }).properties ?? {}));
    }
    p.input = input;
    p.values = splitInput(p, input, declared);

    assertRunVariables(p);
  });
}

/** The run context the transition would leave (run context + `values.context`) against the version's `run_variables_schema` (`422 type_mismatch`, boundary `workflow:<key> run variables`). Stage 2, and again after the transforms of 4b. */
export function assertRunVariables(p: PipelineContext): void {
  const schema = p.version.version.runVariablesSchema;
  if (!schema || Object.keys(schema).length === 0) return;
  // the label snapshot is the server's, not a run variable the workflow declares
  const { [OPTION_LABELS_KEY]: _labels, ...merged } = { ...((p.run.context ?? {}) as Record<string, unknown>), ...p.values.context };
  const res = validate(schema, merged);
  if (!res.ok) {
    throw new PlatformError('type_mismatch', res.issues[0]?.message ?? 'The run variables do not match the workflow schema', {
      boundary: `workflow:${p.version.workflow.key} run variables`,
      issues: res.issues,
    });
  }
}
