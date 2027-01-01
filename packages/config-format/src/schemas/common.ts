import { z } from 'zod';

/** A secret or per-environment value name: `LSQ_KEY`, `${LSQ_KEY}`. */
export const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** A `${NAME}` placeholder inside any string field; resolved per environment from `environments/<env>.yaml` `values:`. */
export const ENV_REF_RE = /\$\{([A-Z][A-Z0-9_]{0,63})\}/;

/** The only form in which a secret appears in a file: its name, never a value. */
export const SecretRefSchema = z.strictObject({ secret: z.string().regex(NAME_RE) });
export type SecretRef = z.infer<typeof SecretRefSchema>;

/** An object key that is also a file or folder name. */
export const FILE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
/** `status: draft-only`, the only value; absent means the file holds the published state. */
export const DraftOnlySchema = z.literal('draft-only');

export const FileKeySchema = z.string().regex(FILE_KEY_RE, 'a key is 1-200 characters: letters, digits, - and _, starting with a letter or digit');

/** A key-path reference: `vehicles`, `vehicles.puc_expiry`, `odo_check`, `leadsquared.search_lead`, `hub_manager`, `car_drop.pending_receive`. */
export const RefSchema = z.string().min(1);

/** Free-form JSON object. */
export const JsonObjectSchema = z.record(z.string(), z.unknown());

const strictCache = new WeakMap<object, z.ZodType>();

/**
 * Makes every object schema inside `schema` reject unknown keys. The `@wb/types` schemas are non-strict (they strip unknown keys),
 * which would let a misspelled key in a file pass silently; a file must say exactly what it means. Free-form values
 * (`z.record`, `z.unknown`) are left alone. Refinements are kept.
 */
export function strictDeep<T extends z.ZodType>(schema: T): T {
  const cached = strictCache.get(schema);
  if (cached !== undefined) return cached as T;
  const def = (schema as any)._zod.def as Record<string, any>;
  const one = (s: z.ZodType): z.ZodType => strictDeep(s);
  let next: z.ZodType = schema;
  switch (def.type) {
    case 'object': {
      const shape: Record<string, z.ZodType> = {};
      for (const [k, v] of Object.entries(def.shape as Record<string, z.ZodType>)) shape[k] = one(v);
      // a function reference in a file never pins a version: the number is chosen when the package is applied
      if ('functionId' in shape && 'versionId' in shape) shape.versionId = z.null();
      next = z.core.clone(schema as never, { ...def, shape, catchall: def.catchall ?? z.never() } as never) as never;
      break;
    }
    case 'array':
      next = z.core.clone(schema as never, { ...def, element: one(def.element) } as never) as never;
      break;
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly':
    case 'catch':
      next = z.core.clone(schema as never, { ...def, innerType: one(def.innerType) } as never) as never;
      break;
    case 'union':
    case 'discriminated_union':
      next = z.core.clone(schema as never, { ...def, options: (def.options as z.ZodType[]).map(one) } as never) as never;
      break;
    case 'record':
      next = z.core.clone(schema as never, { ...def, valueType: one(def.valueType) } as never) as never;
      break;
    case 'tuple':
      next = z.core.clone(schema as never, { ...def, items: (def.items as z.ZodType[]).map(one), rest: def.rest === null || def.rest === undefined ? def.rest : one(def.rest) } as never) as never;
      break;
    case 'intersection':
      next = z.core.clone(schema as never, { ...def, left: one(def.left), right: one(def.right) } as never) as never;
      break;
    case 'pipe':
      next = z.core.clone(schema as never, { ...def, in: one(def.in), out: one(def.out) } as never) as never;
      break;
    case 'lazy':
      next = z.core.clone(schema as never, { ...def, getter: () => one(def.getter()) } as never) as never;
      break;
    default:
      break;
  }
  strictCache.set(schema, next);
  return next as T;
}
