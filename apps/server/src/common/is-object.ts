/** A non-null, non-array object: the narrowing every JSON-shaped boundary (job payloads, configs, effects) checks first. */
export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
