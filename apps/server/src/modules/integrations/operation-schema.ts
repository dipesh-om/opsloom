import type { OperationInputDef, TypeSchema, WbType } from '@wb/types';

const INPUT_TYPES = {
  string: { type: 'string', wb: 'text' },
  number: { type: 'number', wb: 'number' },
  boolean: { type: 'boolean', wb: 'boolean' },
  object: { type: 'object', wb: 'object' },
  array: { type: 'array', wb: 'list' },
} as const satisfies Record<string, { type: TypeSchema['type']; wb: WbType }>;

/**
 * The operation's `input_schema`, derived from its declared `inputs`: an object schema with one property per typed input
 * (`string` text, `number` number, `boolean` boolean, `object` object, `array` list; `any` adds no property, so the value is
 * unconstrained) and `required` from the inputs flagged required. Input keys are validated by the caller (`assertInputs`),
 * and `properties` has no prototype, so a key can never reach `Object.prototype`.
 */
export function deriveInputSchema(inputs: OperationInputDef[]): TypeSchema {
  const properties: Record<string, TypeSchema> = Object.create(null);
  for (const i of inputs) {
    if (i.type === 'any') continue;
    const t = INPUT_TYPES[i.type];
    properties[i.key] = { type: t.type, 'x-wb-type': t.wb, ...(i.label ? { title: i.label } : {}) };
  }
  const required = inputs.filter((i) => i.required).map((i) => i.key);
  return { type: 'object', 'x-wb-type': 'object', properties, ...(required.length ? { required } : {}) };
}
