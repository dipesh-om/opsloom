import * as jsonLogic from 'json-logic-js';
import { PlatformError } from '../errors';

// The Inflow filter dialect: json-logic-js behind an operator allowlist and own-property-only `var`/`missing`.
// Moved out of inflow/mapping/mapping.ts unchanged so `evalLegacy` (legacy.ts) and the sync filters share one copy.
// See mapping.ts for why the rewrite exists (json-logic-js's stock `var` walks the prototype chain).

const SAFE_OPS: Record<string, string> = { var: 'wb_inflow_var', missing: 'wb_inflow_missing', missing_some: 'wb_inflow_missing_some' };

function ownGet(data: unknown, key: string): unknown {
  if (typeof data === 'string') return Object.hasOwn(Object(data), key) ? (data as unknown as Record<string, unknown>)[key] : undefined;
  if (data === null || typeof data !== 'object') return undefined;
  return Object.hasOwn(data, key) ? (data as Record<string, unknown>)[key] : undefined;
}

function safeVar(data: unknown, a?: unknown, b?: unknown): unknown {
  const notFound = b === undefined ? null : b;
  if (a === undefined || a === '' || a === null) return data;
  let cur = data;
  for (const key of String(a).split('.')) {
    if (cur === null || cur === undefined) return notFound;
    cur = ownGet(cur, key);
    if (cur === undefined) return notFound;
  }
  return cur;
}

function safeMissing(data: unknown, args: unknown[]): unknown[] {
  const keys = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  return keys.filter((k) => {
    const v = safeVar(data, k);
    return v === null || v === '';
  });
}

jsonLogic.add_operation(SAFE_OPS.var!, function (this: unknown, a?: unknown, b?: unknown) {
  return safeVar(this, a, b);
});
jsonLogic.add_operation(SAFE_OPS.missing!, function (this: unknown, ...args: unknown[]) {
  return safeMissing(this, args);
});
jsonLogic.add_operation(SAFE_OPS.missing_some!, function (this: unknown, needCount: unknown, options: unknown) {
  const opts = Array.isArray(options) ? options : [];
  const missing = safeMissing(this, [opts]);
  return opts.length - missing.length >= Number(needCount) ? [] : missing;
});

const ALLOWED = new Set([
  ...Object.keys(SAFE_OPS),
  ...['if', '?:', 'and', 'or', 'filter', 'map', 'reduce', 'all', 'none', 'some'],
  ...['==', '===', '!=', '!==', '>', '>=', '<', '<=', '!!', '!', '%', 'in', 'cat', 'substr', '+', '*', '-', '/', 'min', 'max', 'merge'],
]);

export function guardRule(rule: unknown): unknown {
  if (Array.isArray(rule)) return rule.map(guardRule);
  if (rule === null || typeof rule !== 'object') return rule;
  const keys = Object.keys(rule);
  if (keys.length !== 1) return rule; // a literal object
  const op = keys[0]!;
  if (!ALLOWED.has(op)) {
    throw new PlatformError('invalid_config', `Invalid sync filter: unsupported operator ${JSON.stringify(op.slice(0, 64))}`, { reason: 'unsupported_operator' });
  }
  const safe = Object.hasOwn(SAFE_OPS, op) ? SAFE_OPS[op]! : op;
  return Object.fromEntries([[safe, guardRule((rule as Record<string, unknown>)[op])]]);
}

/** Evaluates `rule` over `data` with the guarded json-logic-js. Throws what json-logic-js throws; `guardRule` throws `invalid_config`. */
export function applyInflowLogic(rule: unknown, data: unknown): unknown {
  return jsonLogic.apply(guardRule(rule) as jsonLogic.RulesLogic, data);
}

export const inflowTruthy = (v: unknown): boolean => jsonLogic.truthy(v);

export const ALLOWED_OPS: ReadonlySet<string> = ALLOWED;
