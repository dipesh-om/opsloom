import { COLUMN_KEY_RE } from '@wb/types';
import { assertPhysicalKey } from './ddl/physical';
import type { z } from 'zod';
import { PlatformError } from '../../common/errors';
import { ZodValidationPipe } from '../../common/zod.pipe';

/**
 * `ZodValidationPipe` for create bodies carrying a builder key (module, table, column): a string `key` that fails
 * `^[a-z][a-z0-9_]{0,62}$` is `422 invalid_key` (details `{key}`) before the schema's generic `validation_failed`.
 * Then a table or column key is checked against the reserved-key rule (`422 validation_failed`, "<key> is reserved");
 * module keys have no physical object and skip it. A missing or non-string key is left to the schema.
 */
export class KeyedBodyPipe<S extends z.ZodType> extends ZodValidationPipe<S> {
  constructor(schema: S, private readonly kind: 'table' | 'column' | 'module') {
    super(schema);
  }

  override transform(value: unknown): z.output<S> {
    const key = typeof value === 'object' && value !== null ? (value as { key?: unknown }).key : undefined;
    if (typeof key === 'string' && !COLUMN_KEY_RE.test(key)) {
      throw new PlatformError('invalid_key', 'Keys start with a lowercase letter and use only a-z, 0-9 and _ (at most 63)', { key });
    }
    if (typeof key === 'string' && this.kind !== 'module') assertPhysicalKey(this.kind, key);
    return super.transform(value);
  }
}
