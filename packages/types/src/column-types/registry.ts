import { FILTER_OP_LIST } from '../query/filter-ops.ts';
import { BUILTIN_COLUMN_TYPES } from './builtins.ts';
import type { ColumnTypeDescriptor, ColumnTypeRegistry } from './descriptor.ts';

// (Rev 7 H10, OCP) COLUMN_TYPES: the one registry of column type behaviour. The 21 built-ins are registered at module
// load in ColumnType order; FILTER_OPS, columnTypeSchema and validateCell are views over it. Module graph: this file
// imports only the leaf op list and the built-ins (which import only schema/validate.ts and types), so columns.ts,
// query/filters.ts and schema/*.ts can import it without a cycle.

const TYPE_RE = /^[a-z][a-z0-9_]{1,31}$/;
const OPS: ReadonlySet<string> = new Set(FILTER_OP_LIST);

function invalid(d: ColumnTypeDescriptor): string | null {
  if (typeof d.type !== 'string' || !TYPE_RE.test(d.type)) return `type ${JSON.stringify(d.type)} must match ${TYPE_RE.source}`;
  const bad = d.filterOps.find((op) => !OPS.has(op));
  if (bad !== undefined) return `${d.type}: unknown filter op ${JSON.stringify(bad)}`;
  if (d.facet.unnest && d.storage.shape !== 'array') return `${d.type}: facet.unnest needs storage.shape 'array'`;
  if (d.storage.unique !== null && d.storage.shape === 'json') return `${d.type}: storage.unique is not allowed on shape 'json'`;
  return null;
}

function createRegistry(): ColumnTypeRegistry {
  const byType = new Map<string, ColumnTypeDescriptor>();
  const registry: ColumnTypeRegistry = {
    get(type) {
      const d = byType.get(type);
      if (!d) throw new Error(`unknown_column_type: ${type}`);
      return d;
    },
    has: (type) => byType.has(type),
    list: () => Object.freeze([...byType.values()]),
    register(d) {
      const reason = invalid(d);
      if (reason !== null) throw new Error(`invalid_column_type: ${reason}`);
      if (byType.has(d.type)) throw new Error(`duplicate_column_type: ${d.type}`);
      byType.set(d.type, d);
      // Removes only the descriptor this call registered (idempotent; a later re-registration is left alone).
      return () => {
        if (byType.get(d.type) === d) byType.delete(d.type);
      };
    },
  };
  return registry;
}

export const COLUMN_TYPES: ColumnTypeRegistry = createRegistry();
for (const d of BUILTIN_COLUMN_TYPES) COLUMN_TYPES.register(d);
