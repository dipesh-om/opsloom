// Track L Task 9 (docs/reference/features/functions.md; 02 §3 FunctionsModule): the
// design-time TypeSchema of a binding set, consumed by `checkRef`'s `binding_type` (pinning.ts) and by D/O/E
// design-time checks (transitions, forms, Inflow mappings) that hold their own `FunctionRef`s.
import type { Binding, BindingKind, ColumnDTO, JsonType, RunStatus, TypeSchema } from '@wb/types';
import { fromColumns } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { TableCatalog } from '../tables/table-catalog';
import { tableColumnsLoader } from './table-by-key';

/**
 * `bindingsSchema`'s options (02 §3, Task 9: `interface BindingsSchemaOpts { runVariablesSchema?; callsSchema?;
 * formSchema?; }`). 02 places this alongside `FunctionsModule`'s in-process interfaces (§3), not among the frozen
 * `@wb/types` runtime exports (§5, `packages/types/src/contracts.test.ts` `FROZEN_EXPORTS`), so it stays server-side
 * (this file is its canonical home; `pinning.ts` re-exports it for `functions.service.ts`'s existing import).
 *
 * Table keys (`Binding.table`/`Binding.tables`, 02 §5 `functions.ts`) are resolved by `bindingsSchema` itself, in the
 * given workspace, through the real `TableCatalog` (`tableColumnsLoader`, `table-by-key.ts`): the former
 * `opts.loadTableColumns` was removed by decision Q6 (2026-09-29) when `workspaceId` joined the signature.
 */
export interface BindingsSchemaOpts {
  runVariablesSchema?: TypeSchema;
  callsSchema?: Record<string, TypeSchema>;
  formSchema?: TypeSchema;
}

const RUN_STATUSES: readonly RunStatus[] = ['running', 'completed', 'failed', 'cancelled'];

/** `actor` binding value (`{id, kind, roles, attributes}`, `binding-resolver.ts` `ActorView`). */
export const ACTOR_SCHEMA: TypeSchema = Object.freeze({
  type: 'object',
  'x-wb-type': 'object',
  properties: {
    id: { type: ['string', 'null'], 'x-wb-type': 'text', format: 'uuid' },
    kind: { type: 'string', 'x-wb-type': 'select', enum: ['user', 'workflow', 'inflow', 'system'] },
    roles: { type: 'array', 'x-wb-type': 'list', items: { type: 'string', 'x-wb-type': 'text' } },
    attributes: { type: 'object', 'x-wb-type': 'object' },
  },
  required: ['id', 'kind', 'roles', 'attributes'],
}) as TypeSchema;

/**
 * `schema` binding value (`{[tableKey]: {columns: […]; statuses: {…}}}`, `binding-resolver.ts` `#schema`): the
 * property keys are the use's `tables` (arbitrary, not known until resolution), and `TypeSchema` (02 §5
 * `schema/*.ts`) has no index-signature / `additionalProperties: true` shape to describe "an object keyed by
 * whatever `tables` holds". Declared generically (`toTypeScript` renders a properties-less object as
 * `Record<string, unknown>`) rather than guessing a fixed key set; a function reading a `schema` binding narrows it
 * itself. Documented in `03-interface-resolutions.md` Track L notes.
 */
export const SCHEMA_BINDING_SCHEMA: TypeSchema = Object.freeze({ type: 'object', 'x-wb-type': 'object' }) as TypeSchema;

/** A schema-less object: `toTypeScript` renders a `properties`-less object schema as `Record<string, unknown>`. */
function genericObjectSchema(): TypeSchema {
  return { type: 'object', 'x-wb-type': 'object' };
}

/** `schema.type` (a `JsonType` or `JsonType[]`) with `'null'` added, idempotently. */
function nullable(schema: TypeSchema): TypeSchema {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('null')) return schema;
  return { ...schema, type: [...types, 'null'] as JsonType[] };
}

/** `row`/`lookup`/`query` binding value (`RowView = {id, displayId, version, values}`, `binding-resolver.ts`). */
function rowViewSchema(columns: ColumnDTO[]): TypeSchema {
  return {
    type: 'object',
    'x-wb-type': 'object',
    properties: {
      id: { type: 'string', 'x-wb-type': 'text', format: 'uuid' },
      displayId: { type: 'string', 'x-wb-type': 'text' },
      version: { type: 'number', 'x-wb-type': 'number' },
      // Read shape, hidden columns absent at RUN time; at DESIGN time (here) there is no acting user to hide columns
      // from, so every one of the table's (non-deleted) columns is included — see the file-level note above and
      // `03-interface-resolutions.md` Track L notes. Default `links: 'id'` (human decision 2026-09-28): link cells
      // are the linked row's id, not a `LinkRef`.
      values: fromColumns(columns),
    },
    required: ['id', 'displayId', 'version', 'values'],
  };
}

/** `TableCatalog` is stateless (no constructor dependencies), so one instance serves every design-time resolution. */
const catalog = new TableCatalog();

async function columnsFor(tx: Transaction<DB>, workspaceId: string, b: Binding, kind: BindingKind): Promise<ColumnDTO[]> {
  if (!b.table) throw new PlatformError('validation_failed', `Binding "${b.name}": a ${kind} binding needs a table`);
  return tableColumnsLoader(catalog, workspaceId)(tx, b.table);
}

function runBindingSchema(runVariablesSchema: TypeSchema | undefined): TypeSchema {
  return {
    type: 'object',
    'x-wb-type': 'object',
    properties: {
      id: { type: 'string', 'x-wb-type': 'text', format: 'uuid' },
      runNo: { type: 'number', 'x-wb-type': 'number' },
      state: { type: ['string', 'null'], 'x-wb-type': 'text' },
      status: { type: 'string', 'x-wb-type': 'select', enum: [...RUN_STATUSES] },
      context: runVariablesSchema ?? genericObjectSchema(),
    },
    required: ['id', 'runNo', 'state', 'status', 'context'],
  };
}

function callsBindingSchema(callsSchema: Record<string, TypeSchema> | undefined): TypeSchema {
  const keys = callsSchema ? Object.keys(callsSchema) : [];
  if (keys.length === 0) return genericObjectSchema();
  return { type: 'object', 'x-wb-type': 'object', properties: callsSchema, required: keys };
}

async function schemaOfOneBinding(tx: Transaction<DB>, workspaceId: string, b: Binding, opts: BindingsSchemaOpts): Promise<TypeSchema> {
  switch (b.kind) {
    case 'row':
      return rowViewSchema(await columnsFor(tx, workspaceId, b, 'row'));
    case 'lookup': {
      if (!b.column) throw new PlatformError('validation_failed', `Binding "${b.name}": a lookup binding needs a column`);
      return nullable(rowViewSchema(await columnsFor(tx, workspaceId, b, 'lookup')));
    }
    case 'query':
      return { type: 'array', 'x-wb-type': 'list', items: rowViewSchema(await columnsFor(tx, workspaceId, b, 'query')) };
    case 'actor':
      return ACTOR_SCHEMA;
    case 'run':
      return runBindingSchema(opts.runVariablesSchema);
    case 'form':
      return opts.formSchema ?? genericObjectSchema();
    case 'calls':
      return callsBindingSchema(opts.callsSchema);
    case 'schema':
      return SCHEMA_BINDING_SCHEMA;
    default:
      return genericObjectSchema();
  }
}

/**
 * `bindingsSchema(tx, workspaceId, bindings, opts)` (02 §3 FunctionsModule, Task 9): an object schema with one property per
 * binding (every binding always resolves to a value, so every property is `required`; `lookup`'s value is itself
 * nullable). Consumed by `checkRef`'s `binding_type` (`pinning.ts`) and by D/O/E design-time checks.
 */
export async function bindingsSchema(tx: Transaction<DB>, workspaceId: string, bindings: Binding[], opts: BindingsSchemaOpts): Promise<TypeSchema> {
  const properties: Record<string, TypeSchema> = {};
  const required: string[] = [];
  for (const b of bindings) {
    properties[b.name] = await schemaOfOneBinding(tx, workspaceId, b, opts);
    required.push(b.name);
  }
  const schema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties };
  if (required.length > 0) schema.required = required;
  return schema;
}
