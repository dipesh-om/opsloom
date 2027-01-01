import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { KekProvider, WrappedDek } from './kek-provider';
import { parseLocalKek } from './local-key';

const LOCAL_KEK_NAME = 'local:v1';
const NONCE = 12;
const TAG = 16;

/**
 * Dev/CI KEK: AES-256-GCM with a 32-byte key from `SECRETS_LOCAL_KEK`. `wrapped = nonce(12) | ciphertext | tag(16)`, AAD
 * as given. Refuses to be constructed when `NODE_ENV=production` unless `allowProduction` (D16, the explicit opt-in
 * SECRETS_LOCAL_KEK_ALLOW_PRODUCTION validated by config/env.ts) is passed.
 */
export class LocalKekProvider implements KekProvider {
  readonly kind = 'local' as const;
  readonly #key: Buffer;

  constructor(keyMaterial: string | Buffer, nodeEnv: string | undefined = process.env.NODE_ENV, allowProduction = false) {
    if (nodeEnv === 'production' && !allowProduction) throw new Error('LocalKekProvider must not be used when NODE_ENV=production');
    this.#key = typeof keyMaterial === 'string' ? parseLocalKek(keyMaterial) : Buffer.from(keyMaterial);
    if (this.#key.length !== 32) throw new Error('LocalKekProvider: the key must be 32 bytes');
  }

  async wrap(dek: Buffer, aad: Buffer): Promise<WrappedDek> {
    const nonce = randomBytes(NONCE);
    const c = createCipheriv('aes-256-gcm', this.#key, nonce);
    c.setAAD(aad);
    const ct = Buffer.concat([c.update(dek), c.final()]);
    return { wrapped: Buffer.concat([nonce, ct, c.getAuthTag()]), kekName: LOCAL_KEK_NAME };
  }

  async unwrap(wrapped: Buffer, aad: Buffer, kekName: string): Promise<Buffer> {
    if (kekName !== LOCAL_KEK_NAME) throw new Error('LocalKekProvider: the DEK was not wrapped by the local KEK');
    if (wrapped.length < NONCE + TAG) throw new Error('LocalKekProvider: wrapped DEK is truncated');
    const d = createDecipheriv('aes-256-gcm', this.#key, wrapped.subarray(0, NONCE));
    d.setAAD(aad);
    d.setAuthTag(wrapped.subarray(wrapped.length - TAG));
    return Buffer.concat([d.update(wrapped.subarray(NONCE, wrapped.length - TAG)), d.final()]);
  }

  async primaryName(): Promise<string> {
    return LOCAL_KEK_NAME;
  }
}
