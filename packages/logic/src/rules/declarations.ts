// TypeScript declarations for a code rule's editor (spec §5.5), built from the rule's own types. They fit Track F's
// `WRAP_PREFIX` `const __wb_main: typeof main = (`. Browser-safe and pure.
import { HELPERS_DTS } from '@wb/functions';
import type { RuleDefinition, RuleType } from '@wb/types';

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const prop = (name: string) => (IDENT.test(name) ? name : JSON.stringify(name));

/** number and currency are `number`; text, date and datetime are `string`; lists are `T[]`; records are object types. */
export function tsType(t: RuleType): string {
  if (t === 'number' || t === 'currency') return 'number';
  if (t === 'text' || t === 'date' || t === 'datetime') return 'string';
  if (t === 'boolean') return 'boolean';
  if ('list' in t) {
    const inner = tsType(t.list);
    return /^[A-Za-z]+$/.test(inner) || inner.startsWith('{') ? `${inner}[]` : `(${inner})[]`;
  }
  const fields = Object.entries(t.record).map(([n, ft]) => `${prop(n)}: ${tsType(ft)};`);
  return fields.length === 0 ? '{}' : `{ ${fields.join(' ')} }`;
}

export function ruleDeclarations(def: RuleDefinition): string {
  const inputs = Object.entries(def.inputs ?? {}).map(([n, d]) => {
    // Absent optional inputs reach the code as null; a default or a required input is always there.
    const has = d.required || (d.default !== undefined && d.default !== null);
    return `  ${prop(n)}: ${tsType(d.type)}${has ? '' : ' | null'};`;
  });
  const params = Object.entries(def.params ?? {}).map(([n, d]) => `  ${prop(n)}: ${tsType(d.type)};`);
  return [
    `interface Input {\n${[...inputs, '  as_of: string;'].join('\n')}\n}`,
    `interface Params {\n${params.join('\n')}${params.length > 0 ? '\n' : ''}}`,
    `type Output = ${tsType(def.output.type)};`,
    'declare function main(input: Input, params: Params, h: Helpers): Output;',
    HELPERS_DTS,
  ].join('\n');
}
