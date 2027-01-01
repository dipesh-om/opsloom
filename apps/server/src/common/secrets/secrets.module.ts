import { Module } from '@nestjs/common';
import { ENV, type Env } from '../../config/env';
import { PlatformError } from '../errors';
import { KEK_PROVIDER, type KekProvider } from './kek-provider';
import { KEY_STORE } from './key-store';
import { KmsKekProvider } from './kms-kek.provider';
import { LocalKekProvider } from './local-kek.provider';
import { KMS_KEK_URI } from './local-key';
import { PgKeyStore } from './pg-key-store';
import { PgSensitiveStore } from './pg-sensitive-store';
import { SecretBox } from './secret-box';
import { SENSITIVE_STORE, SensitiveValueService } from './sensitive-value.service';
import { SecretsAdminService } from './secrets-admin.service';
import { SecretsRewrapConsumer } from './secrets-rewrap.consumer';

/** The `KekProvider` for `SECRETS_KEK`: Cloud KMS for `gcp-kms://...`, the local one for `local` (the local one refuses production unless the D16 opt-in SECRETS_LOCAL_KEK_ALLOW_PRODUCTION is set; config/env.ts validates the key,
 * which may come from SECRETS_LOCAL_KEK_FILE). */
export function kekProviderFromEnv(env: Pick<Env, 'SECRETS_KEK' | 'SECRETS_LOCAL_KEK' | 'NODE_ENV'> & { SECRETS_LOCAL_KEK_ALLOW_PRODUCTION?: boolean }): KekProvider {
  const m = KMS_KEK_URI.exec(env.SECRETS_KEK ?? '');
  if (m) return new KmsKekProvider(m[1]!);
  if (env.SECRETS_KEK === 'local' && env.SECRETS_LOCAL_KEK) return new LocalKekProvider(env.SECRETS_LOCAL_KEK, env.NODE_ENV, env.SECRETS_LOCAL_KEK_ALLOW_PRODUCTION === true);
  // Unreachable with a validated `Env` (config/env.ts rejects it at boot). In production fail here, at the factory; a bare
  // or stubbed env elsewhere gets a provider that refuses every call, so a module graph can still be compiled without a KEK.
  if (env.NODE_ENV === 'production') throw new Error('SECRETS_KEK is not usable: set it to a gcp-kms:// key');
  const refuse = (): never => {
    throw new PlatformError('not_ready', 'The secret store is not available');
  };
  return { kind: env.SECRETS_KEK?.startsWith('gcp-kms://') ? 'gcp-kms' : 'local', wrap: refuse, unwrap: refuse, primaryName: refuse };
}

/**
 * Envelope encryption of secrets (spec 12): `SecretBox` for the callers, `SecretsAdminService` for DEK rotation and
 * re-wrapping, `SecretsRewrapConsumer` for the scheduled re-wrap after a KEK rotation. Needs the global `EnvModule`, `HealthModule` (metrics) and `DbModule` (`DbService`, for the admin service).
 */
@Module({
  providers: [
    { provide: KEK_PROVIDER, useFactory: kekProviderFromEnv, inject: [ENV] },
    { provide: KEY_STORE, useClass: PgKeyStore },
    { provide: SENSITIVE_STORE, useClass: PgSensitiveStore },
    SecretBox,
    SensitiveValueService,
    SecretsAdminService,
    SecretsRewrapConsumer,
  ],
  exports: [SecretBox, SensitiveValueService, SecretsAdminService, KEK_PROVIDER, KEY_STORE],
})
export class SecretsModule {}
