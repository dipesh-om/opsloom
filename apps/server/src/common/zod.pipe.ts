import type { PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { PlatformError } from './errors';

/** Parses a body/query/param with a zod schema; failure → 422 `validation_failed` with `details.issues`. */
export class ZodValidationPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.output<S> {
    const r = this.schema.safeParse(value);
    if (!r.success) throw new PlatformError('validation_failed', 'Invalid request', { issues: r.error.issues });
    return r.data;
  }
}
