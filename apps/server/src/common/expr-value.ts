/** An effect value `{expr: JsonLogic}` (Track R Task 56): an object whose one key is `expr`. Pure, so the validators can share it. */
export const isExprValue = (v: unknown): v is { expr: unknown } => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && Object.hasOwn(v, 'expr');
