import { Global, Module } from '@nestjs/common';
import type { z } from 'zod';
import { EnvSchema } from './env-schema';

export { DEV_OAUTH_STATE_SECRET, DEV_STORAGE_TOKEN_SECRET, EnvSchema } from './env-schema';

export type Env = z.output<typeof EnvSchema>;

/** Where a development or test server listens when `LISTEN_HOST` is not set. */
export const LOOPBACK_HOST = '127.0.0.1';

/** Parses raw environment variables; throws an Error naming every invalid variable. Empty strings count as unset. */
export function parseEnv(raw: Record<string, string | undefined>): Env {
  // The emulator host must never reach production, in any form (an empty value included): checked on the raw input.
  if (raw.NODE_ENV === 'production' && raw.STORAGE_EMULATOR_HOST !== undefined) {
    throw new Error('Invalid environment:\n  STORAGE_EMULATOR_HOST: must not be set when NODE_ENV=production');
  }
  const cleaned = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined && v !== ''));
  // NODE_ENV defaults to development in the schema, which would silently wrap secrets with the public dev KEK in a
  // deployment that forgot NODE_ENV: with neither set, refuse to start.
  if (cleaned.NODE_ENV === undefined && cleaned.SECRETS_KEK === undefined) {
    throw new Error('Invalid environment:\n  SECRETS_KEK: is not set and NODE_ENV was not set explicitly; set SECRETS_KEK (a gcp-kms:// key), or set NODE_ENV=development or NODE_ENV=test to use the local development key');
  }
  // Dev-only flag: an unset NODE_ENV defaults to development in the schema, so require it to be explicit on the raw input.
  if ((cleaned.RATE_LIMIT_SEED_EXEMPT === '1' || cleaned.RATE_LIMIT_SEED_EXEMPT === 'true') && cleaned.NODE_ENV !== 'development' && cleaned.NODE_ENV !== 'test') {
    throw new Error('Invalid environment:\n  RATE_LIMIT_SEED_EXEMPT: is not allowed in production, and needs NODE_ENV=development or NODE_ENV=test set explicitly');
  }
  // A development or test server runs with published passwords and keys, so unless told otherwise it answers this machine only.
  // Decided on the raw NODE_ENV: a deployment that never set it keeps binding every address, as production does.
  if (cleaned.LISTEN_HOST === undefined && (cleaned.NODE_ENV === 'development' || cleaned.NODE_ENV === 'test')) cleaned.LISTEN_HOST = LOOPBACK_HOST;
  const r = EnvSchema.safeParse(cleaned);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`);
    throw new Error(`Invalid environment:\n  ${lines.join('\n  ')}`);
  }
  return r.data;
}

export const ENV = Symbol('ENV');

/** Makes the parsed `Env` injectable everywhere as `@Inject(ENV)` (parsed when the module graph is built). */
@Global()
@Module({ providers: [{ provide: ENV, useFactory: (): Env => parseEnv(process.env) }], exports: [ENV] })
export class EnvModule {}
