import { renderInputs, resolvePath } from '@wb/forms/logic';
import type { JsonLogic } from '@wb/types';
import { passesLegacyChecked } from '../../common/logic/legacy';
import type { EngineRuleEnv } from './rule-support';

// Engine templates (R26): a port of v2 `private.render` whose `{{…}}` handling is delegated to `renderInputs`, so
// forms, the integrations executor and the engine render the same template byte-for-byte.

/** Sets an own property, so a `__proto__` key in a template stays data (as in jsonb) instead of a prototype. */
function put(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Renders a mapping template against a root document:
 * - a string starting `$.` copies the value at that path, of any JSON type (missing → null);
 * - other strings follow `renderInputs`: exactly `{{path}}` keeps the value's type (missing → null), `{{path}}`
 *   tokens in other text interpolate their text forms (missing → ''); substituted values are never re-expanded;
 * - objects and arrays recurse; any other value is returned as is (undefined → null).
 * `{}` renders literally as `{}`: callers that treat an empty mapping as "pass the context" decide that themselves.
 */
export function renderMapping(tpl: unknown, root: unknown): unknown {
  if (typeof tpl === 'string') {
    if (tpl.startsWith('$.')) {
      const v = resolvePath(root, tpl);
      return v === undefined ? null : v;
    }
    return renderInputs(tpl, root);
  }
  if (Array.isArray(tpl)) return tpl.map((t) => renderMapping(t, root));
  if (tpl !== null && typeof tpl === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(tpl as Record<string, unknown>)) put(out, k, renderMapping(v, root));
    return out;
  }
  return tpl === undefined ? null : tpl;
}

/** v2 `private.passes`: a null (or absent) rule passes; otherwise the rule's result is judged by `private.truthy`; an evaluation error is false. */
export function passes(rule: unknown, data: unknown, env?: EngineRuleEnv): boolean {
  return passesChecked(rule, data, env).passed;
}

/** `passes`, saying whether the rule errored (`errored`, `passed` false: fails closed) so the caller can record it. */
export function passesChecked(rule: unknown, data: unknown, env?: EngineRuleEnv): { passed: boolean; errored: boolean } {
  if (rule === null || rule === undefined) return { passed: true, errored: false };
  return passesLegacyChecked(rule, data, { dialect: 'forms', ...(env?.rules ? { rules: env.rules } : {}), ...(env?.asOf ? { asOf: env.asOf } : {}) });
}
