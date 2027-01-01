import { type ColumnDTO, fromColumns, isAssignable, type MappingTarget, type Problem, type TypeIssue, type TypeSchema } from '@wb/types';
import { PlatformError } from '../../common/errors';
import { checkMapping, inferMappingSchema } from './typing';

// Design-time typing of the value mappings a saved transition or emitter carries (R26), pure over declared schemas:
// the bound table's columns (`fromColumns`), the version's `run_variables_schema`, a transition's input schema and an
// event type's payload schema. What no schema declares is not checked here (publish/validate cover it).

const OBJECT: TypeSchema = { type: 'object', 'x-wb-type': 'object' };
const TEXT: TypeSchema = { type: 'string', 'x-wb-type': 'text' };
const NUMBER: TypeSchema = { type: 'number', 'x-wb-type': 'number' };
const nullableOf = (s: TypeSchema): TypeSchema => ({ ...s, type: [...(Array.isArray(s.type) ? s.type : [s.type]), 'null'] as TypeSchema['type'] });

const ARRAY_INDEX = /^ *[+-]?[0-9]+$/;
const EXACT_TOKEN = /^\{\{\s*([A-Za-z0-9_.$]+)\s*\}\}$/;
const types = (s: TypeSchema): string[] => (Array.isArray(s.type) ? s.type : [s.type]);

/** What a saved definition is checked against. */
export interface CheckEnv {
  /** Live columns of the bound table; null for a standalone workflow. */
  columns: ColumnDTO[] | null;
  /** The version's `run_variables_schema`, or null when none is declared. */
  runVariables: TypeSchema | null;
}

/** `422 invalid_definition` with the frozen `{problems: Problem[]}` details (02 error catalogue). */
export const invalidDefinition = (problems: Problem[]): PlatformError =>
  new PlatformError('invalid_definition', problems[0]?.message ?? 'Invalid definition', { problems });

const typeMismatch = (boundary: string, issues: TypeIssue[]): PlatformError =>
  new PlatformError('type_mismatch', issues[0].message ? `${issues[0].path}: ${issues[0].message}` : 'Type mismatch', { boundary, issues });

function writableSchema(columns: ColumnDTO[]): TypeSchema {
  return fromColumns(columns, { forWrite: true });
}

/** Keys of the columns a transition input or emitter may write (not deleted, system or status columns): the one publish/run-time predicate. */
export function writableColumnKeys(columns: ColumnDTO[]): Set<string> {
  return new Set(Object.keys(writableSchema(columns).properties ?? {}));
}

/** The sub-schema of `schema` at a dot path of properties; undefined when it is not declared. */
function schemaAtPath(schema: TypeSchema, path: string): TypeSchema | undefined {
  let cur: TypeSchema | undefined = schema;
  for (const seg of path.split('.')) {
    if (!cur || !cur.properties || !Object.prototype.hasOwnProperty.call(cur.properties, seg)) return undefined;
    cur = cur.properties[seg];
  }
  return cur;
}

/**
 * `mappings` of a transition (input field key → column or run path): each input field must fit its target. Fields
 * mapped into columns are checked against `fromColumns(columns, { forWrite: true })` in one `checkMapping`;
 * fields mapped into a run path are checked against `run_variables_schema` when it declares that path. Nothing is
 * typed when the transition declares no input schema (its input comes from a form) or the target is undeclared; a
 * `{column}` target must still exist and be writable then.
 * Throws `type_mismatch` (details `{boundary: 'transition:<key>', issues}`) or `invalid_definition` (details `{problems}`).
 */
export function checkTransitionMappings(env: CheckEnv, transitionKey: string, inputSchema: TypeSchema | null, mappings: Record<string, MappingTarget>): void {
  if (Object.keys(mappings).length === 0) return;
  const boundary = `transition:${transitionKey}`;
  const columnMapping: Record<string, string> = {};
  for (const [field, target] of Object.entries(mappings)) {
    if ('column' in target) {
      if (!env.columns) continue;
      if (Object.prototype.hasOwnProperty.call(columnMapping, target.column)) {
        throw invalidDefinition([{ level: 'error', code: 'duplicate_column_mapping', message: `Column '${target.column}' is mapped by more than one input field`, path: `mappings.${field}` }]);
      }
      columnMapping[target.column] = `$.${field}`;
    }
  }
  if (env.columns && Object.keys(columnMapping).length > 0) {
    const write = writableSchema(env.columns);
    const properties: Record<string, TypeSchema> = {};
    for (const col of Object.keys(columnMapping)) {
      const declared = write.properties && Object.prototype.hasOwnProperty.call(write.properties, col) ? write.properties[col] : undefined;
      if (!declared) throw invalidDefinition([{ level: 'error', code: 'unknown_column', message: `'${col}' is not a writable column of the bound table`, path: `mappings.${columnMapping[col].slice(2)}` }]);
      properties[col] = declared;
    }
    const target: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties, required: (write.required ?? []).filter((c) => c in properties) };
    if (inputSchema) {
      const issues = checkMapping(boundary, columnMapping, inputSchema, target);
      if (issues.length > 0) throw typeMismatch(boundary, issues);
    }
  }
  if (inputSchema && env.runVariables?.properties) {
    for (const [field, target] of Object.entries(mappings)) {
      if (!('run' in target)) continue;
      const declared = schemaAtPath(env.runVariables, target.run);
      if (!declared) continue;
      const issues = checkMapping(boundary, { [field]: `$.${field}` }, inputSchema, { type: 'object', 'x-wb-type': 'object', properties: { [field]: declared }, required: [field] });
      if (issues.length > 0) throw typeMismatch(boundary, issues);
    }
  }
}

// ------------------------------------------------------------------------------------------------ emitters

/** Where in a transition's world an emitter runs, for the shape of its root. */
export interface EmitterRootOpts {
  /** The input schema of the emitter's transition (`transition` emitters), when declared. */
  transitionInput?: TypeSchema | null;
}

/**
 * The root an emitter's `payloadMapping` renders against (`EngineRoot`), as far as it is declared: `row` (the bound table's
 * columns), `run.context` (`run_variables_schema`) and `input` (the transition's input schema). What is not declared is
 * an object without `properties` ("opaque"): paths into it are not checked.
 */
export function emitterRootSchema(env: CheckEnv, opts: EmitterRootOpts = {}): TypeSchema {
  const keyName: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { key: TEXT, name: TEXT }, required: ['key', 'name'] };
  const context = env.runVariables?.properties ? env.runVariables : OBJECT;
  const row = env.columns ? fromColumns(env.columns, { links: 'ref' }) : nullableOf(OBJECT);
  return {
    type: 'object',
    'x-wb-type': 'object',
    properties: {
      row,
      run: {
        type: 'object',
        'x-wb-type': 'object',
        properties: {
          id: TEXT,
          runNo: NUMBER,
          workflowKey: TEXT,
          state: nullableOf(TEXT),
          status: TEXT,
          context,
          depth: NUMBER,
          correlationKey: nullableOf(TEXT),
          startedBy: nullableOf(TEXT),
          startedByRoles: { type: 'array', 'x-wb-type': 'list', items: TEXT },
          parentRunId: nullableOf(TEXT),
        },
      },
      input: opts.transitionInput?.properties ? opts.transitionInput : OBJECT,
      actor: OBJECT,
      calls: OBJECT,
      now: { type: 'string', 'x-wb-type': 'datetime', format: 'date-time' },
      transition: keyName,
      from: keyName,
      to: keyName,
      payload: OBJECT,
    },
  };
}

/** The `$.path` (or exact `{{path}}`) references inside a mapping template. */
function paths(tpl: unknown, out: string[] = []): string[] {
  if (typeof tpl === 'string') {
    const p = tpl.startsWith('$.') ? tpl.slice(2) : EXACT_TOKEN.exec(tpl)?.[1];
    if (p !== undefined) out.push(p);
  } else if (Array.isArray(tpl)) {
    for (const t of tpl) paths(t, out);
  } else if (tpl !== null && typeof tpl === 'object') {
    for (const t of Object.values(tpl)) paths(t, out);
  }
  return out;
}

/** True when `path` runs into a part of `source` no schema declares (an object without properties, an untyped array). */
function entersOpaque(source: TypeSchema, path: string): boolean {
  let cur = source;
  for (const seg of path.trim().split('.')) {
    const t = types(cur);
    if (t.includes('array') && ARRAY_INDEX.test(seg)) {
      if (!cur.items) return true;
      cur = cur.items;
    } else if (t.includes('object')) {
      if (!cur.properties) return true;
      if (!Object.prototype.hasOwnProperty.call(cur.properties, seg)) return false; // declared object, unknown key: a real error
      cur = cur.properties[seg];
    } else {
      return false;
    }
  }
  return false;
}

/**
 * `payloadMapping` of an `event` emitter against the event type's payload schema. Top-level payload keys that read an
 * undeclared part of the root are left out of the check (on both sides); an empty mapping passes the run context and
 * is not checked. Throws `type_mismatch` (details `{boundary, issues}`).
 */
export function checkEmitterPayload(env: CheckEnv, boundary: string, payloadMapping: Record<string, unknown>, payloadSchema: TypeSchema | null, opts: EmitterRootOpts = {}): void {
  if (!payloadSchema?.properties || Object.keys(payloadMapping).length === 0) return;
  const source = emitterRootSchema(env, opts);
  const mapping: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payloadMapping)) {
    if (!paths(v).some((p) => entersOpaque(source, p))) Object.defineProperty(mapping, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  const properties: Record<string, TypeSchema> = {};
  for (const [k, s] of Object.entries(payloadSchema.properties)) if (Object.prototype.hasOwnProperty.call(mapping, k) || !(k in payloadMapping)) properties[k] = s;
  const target: TypeSchema = { ...payloadSchema, properties, required: (payloadSchema.required ?? []).filter((k) => k in properties) };
  const issues = checkMapping(boundary, mapping, source, target);
  if (issues.length > 0) throw typeMismatch(boundary, issues);
}

/**
 * `writeBack` (result field → column or run path) of an emitter: a column target must be a writable column of the
 * bound table (`invalid_definition` otherwise). A standalone workflow has no table to check against.
 */
export function checkWriteBack(env: CheckEnv, boundary: string, writeBack: Record<string, MappingTarget> | null): void {
  if (!writeBack || !env.columns) return;
  const write = writableSchema(env.columns);
  for (const [field, target] of Object.entries(writeBack)) {
    if (!('column' in target)) continue;
    if (!write.properties || !Object.prototype.hasOwnProperty.call(write.properties, target.column)) {
      throw invalidDefinition([{ level: 'error', code: 'unknown_column', message: `'${target.column}' is not a writable column of the bound table (${boundary})`, path: `writeBack.${field}` }]);
    }
  }
}

// ------------------------------------------------------------------------------------------------ pre-calls

/** True for a schema that declares something (`{}` and `null` mean "not declared"): only declared schemas are typed. */
const declares = (s: TypeSchema | null | undefined): s is TypeSchema => s !== null && s !== undefined && typeof s === 'object' && (s as { type?: unknown }).type !== undefined;

/** The document a pre-call's `inputs` render against at stage 4: `{row, input, run, actor}` (no `calls`: pre-calls do not see each other). */
function preCallRootSchema(env: CheckEnv, transitionInput: TypeSchema | null): TypeSchema {
  const full = emitterRootSchema(env, { transitionInput });
  const properties: Record<string, TypeSchema> = {};
  for (const k of ['row', 'run', 'input', 'actor']) properties[k] = (full.properties as Record<string, TypeSchema>)[k];
  return { type: 'object', 'x-wb-type': 'object', properties, required: Object.keys(properties) };
}

/**
 * `inputs` of a pre-call (templates over `{row, input, run, actor}`) against the operation's `input_schema`. Nothing is
 * typed when the operation declares no schema; an input key that reads an undeclared part of the root is left out on both
 * sides (as `checkEmitterPayload`). A key the operation does not declare is not an error here (the executor validates the
 * rendered inputs). Throws `type_mismatch` (details `{boundary, issues}`) for real mismatches; returns the nullability-only
 * issues ("may be empty / missing") for the caller to report as warnings.
 */
export function checkPreCallInputs(env: CheckEnv, boundary: string, rawInputs: Record<string, unknown>, inputSchema: TypeSchema | null, transitionInput: TypeSchema | null): TypeIssue[] {
  if (!declares(inputSchema)) return [];
  // stage 4 renders with `renderInputs`: only exact `{{path}}` keeps a type, a string starting `$.` is literal text
  const inputs = literalDollar(rawInputs) as Record<string, unknown>;
  const source = preCallRootSchema(env, transitionInput);
  const mapping: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (!paths(v).some((p) => entersOpaque(source, p))) Object.defineProperty(mapping, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  const properties: Record<string, TypeSchema> = {};
  for (const [k, s] of Object.entries(inputSchema.properties ?? {})) if (Object.prototype.hasOwnProperty.call(mapping, k) || !(k in inputs)) properties[k] = s;
  const target: TypeSchema = { ...inputSchema, properties, required: (inputSchema.required ?? []).filter((k) => k in properties) };
  // an empty mapping would mean "pass the source" to inferMappingSchema: an empty object is what an empty `inputs` renders
  const issues =
    Object.keys(mapping).length === 0
      ? isAssignable({ type: 'object', 'x-wb-type': 'object', properties: {}, required: [] }, target).issues.map((i) => ({ ...i, path: i.path === '' ? boundary : `${boundary}.${i.path}` }))
      : checkMapping(boundary, mapping, source, target);
  // "may be empty / missing" alone is a warning: the shape of the data cannot prove the value is there, the executor validates it
  const isNullability = (i: TypeIssue): boolean => i.message.startsWith('May be empty') || i.message.startsWith('May be missing');
  const errors = issues.filter((i) => !isNullability(i));
  if (errors.length > 0) throw typeMismatch(boundary, errors);
  return issues;
}

/** A string starting `$.` is text to `renderInputs`; the mapping typing would read it as a path, so it is neutralised here. */
function literalDollar(v: unknown): unknown {
  if (typeof v === 'string') return v.startsWith('$.') ? ` ${v}` : v;
  if (Array.isArray(v)) return v.map(literalDollar);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) Object.defineProperty(out, k, { value: literalDollar(x), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return v;
}

/** What `map` and `pass` of a pre-call read: `{ok, status, body}`, `body` typed by the operation's `output_schema`. */
function preCallResultSchema(outputSchema: TypeSchema): TypeSchema {
  const properties: Record<string, TypeSchema> = { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, status: nullableOf(NUMBER), body: outputSchema };
  return { type: 'object', 'x-wb-type': 'object', properties, required: ['ok', 'status', 'body'] };
}

/**
 * `map` (`$.path` over `{status, body}`) of a pre-call: every path must be one the operation's `output_schema` declares
 * (`status` is a number, `body` the output). Nothing is typed when the operation declares no output schema. Throws
 * `type_mismatch` (details `{boundary, issues}`).
 */
export function checkPreCallMap(boundary: string, map: Record<string, string>, outputSchema: TypeSchema | null): void {
  if (!declares(outputSchema) || Object.keys(map).length === 0) return;
  inferMappingSchema(map, preCallResultSchema(outputSchema), boundary);
}

/**
 * `pass` (JsonLogic over `{ok, status, body}`): a `var` may only start at `ok`, `status` or `body`, and a path into `body`
 * must be one the operation's `output_schema` declares (when it declares one). Returns the offending paths as issues.
 */
export function checkPreCallPass(boundary: string, varPaths: string[], outputSchema: TypeSchema | null): TypeIssue[] {
  const issues: TypeIssue[] = [];
  const source = declares(outputSchema) ? preCallResultSchema(outputSchema) : null;
  for (const raw of varPaths) {
    // the evaluator strips a leading `$.` and reads '' / `$` as the whole {ok, status, body}
    const path = raw.trim().replace(/^\$\./, '');
    if (path === '' || path === '$') continue;
    const root = path.split('.')[0];
    if (root !== 'ok' && root !== 'status' && root !== 'body') {
      issues.push({ path: boundary, expected: 'ok, status or body', message: `A pre-call pass rule reads only ok, status and body, not '${path}'` });
      continue;
    }
    if (!source || entersOpaque(source, path)) continue;
    try {
      inferMappingSchema({ v: `$.${path}` }, source, boundary);
    } catch (e) {
      if (!(e instanceof PlatformError)) throw e;
      issues.push({ path: boundary, expected: 'a path of the operation output', message: `Unknown path '${path}' in the pass rule` });
    }
  }
  return issues;
}
