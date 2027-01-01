import { DEV_LOCAL_KEK_HEX } from './local-key';
import { KmsKekProvider } from './kms-kek.provider';
import { LocalKekProvider } from './local-kek.provider';
import { consumerMetadataOf } from '../../modules/jobs/consumer.decorator';
import { queueForKind } from '../../modules/jobs/queues';
import { SYSTEM_SCHEDULERS } from '../../modules/jobs/system-schedulers';
import { kekProviderFromEnv, SecretsModule } from './secrets.module';
import { SECRETS_REWRAP_KIND, SecretsRewrapConsumer } from './secrets-rewrap.consumer';

const KMS = 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek';

describe('[security] kekProviderFromEnv', () => {
  it('SECRETS_KEK=local gives the local provider', () => {
    const p = kekProviderFromEnv({ SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: DEV_LOCAL_KEK_HEX, NODE_ENV: 'development' });
    expect(p).toBeInstanceOf(LocalKekProvider);
  });

  it('the local provider still refuses production when handed a production env', () => {
    expect(() => kekProviderFromEnv({ SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: DEV_LOCAL_KEK_HEX, NODE_ENV: 'production' })).toThrow(/production/i);
  });

  it('a gcp-kms URI gives the KMS provider on the crypto key (no call is made here)', () => {
    const p = kekProviderFromEnv({ SECRETS_KEK: KMS, SECRETS_LOCAL_KEK: undefined, NODE_ENV: 'production' });
    expect(p).toBeInstanceOf(KmsKekProvider);
    expect((p as KmsKekProvider).keyName).toBe(KMS.slice('gcp-kms://'.length));
  });

  it('the local provider is allowed in production only with the explicit opt-in', () => {
    const good = 'ab'.repeat(32);
    expect(kekProviderFromEnv({ SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: good, NODE_ENV: 'production', SECRETS_LOCAL_KEK_ALLOW_PRODUCTION: true }).kind).toBe('local');
    expect(() => kekProviderFromEnv({ SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: good, NODE_ENV: 'production', SECRETS_LOCAL_KEK_ALLOW_PRODUCTION: false })).toThrow(/production/i);
  });
  it('an unusable value in production throws at the factory', () => {
    expect(() => kekProviderFromEnv({ NODE_ENV: 'production' } as never)).toThrow(/SECRETS_KEK/);
    expect(() => kekProviderFromEnv({ NODE_ENV: 'production', SECRETS_KEK: 'local' } as never)).toThrow();
  });

  it('the refuse-all fallback reports its kind accurately', () => {
    expect(kekProviderFromEnv({ NODE_ENV: 'test', SECRETS_KEK: 'local' } as never).kind).toBe('local');
    expect(kekProviderFromEnv({ NODE_ENV: 'test', SECRETS_KEK: 'gcp-kms://bogus' } as never).kind).toBe('gcp-kms');
  });

  it('an unusable value yields a provider that refuses every call with not_ready (module graphs still compile)', async () => {
    const p = kekProviderFromEnv({ NODE_ENV: 'test' } as never);
    expect(() => p.wrap(Buffer.alloc(32), Buffer.alloc(1))).toThrow(expect.objectContaining({ code: 'not_ready' }));
  });
});

describe('[security] SecretsModule wires the KEK-rotation re-wrap (FF2)', () => {
  it('registers SecretsRewrapConsumer as a provider', () => {
    const providers: unknown[] = Reflect.getMetadata('providers', SecretsModule) ?? [];
    expect(providers).toContain(SecretsRewrapConsumer);
  });

  it('the consumer listens on the queue its kind routes to', () => {
    expect(queueForKind(SECRETS_REWRAP_KIND)).toBe('wb_platform');
    const meta = consumerMetadataOf(Object.create(SecretsRewrapConsumer.prototype));
    expect(meta?.queue).toBe('wb_platform');
    expect(meta?.opts.kinds).toContain(SECRETS_REWRAP_KIND);
  });

  it('a system scheduler fans the re-wrap out to every workspace that holds a DEK', () => {
    expect(SYSTEM_SCHEDULERS.find((s) => s.call === 'select private.enqueue_secrets_rewraps()')).toBeDefined();
  });
});
