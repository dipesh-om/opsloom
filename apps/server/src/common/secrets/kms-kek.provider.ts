import { KeyManagementServiceClient } from '@google-cloud/kms';
import { crc32c } from './crc32c';
import type { KekProvider, WrappedDek } from './kek-provider';

/** The slice of `KeyManagementServiceClient` this provider uses (a mock in tests). */
export interface KmsClientLike {
  encrypt(req: Record<string, unknown>): Promise<[Record<string, any>, ...unknown[]]>;
  decrypt(req: Record<string, unknown>): Promise<[Record<string, any>, ...unknown[]]>;
}

const asBuffer = (v: unknown): Buffer => (typeof v === 'string' ? Buffer.from(v, 'base64') : Buffer.from(v as Uint8Array));
// gax returns the CRC32C fields as `{ value }` wrappers whose value is a STRING (int64) in the JS client, hence `num`;
// comparing them to a number with `===` would always fail.
const num = (v: unknown): number => Number(v === null || v === undefined ? NaN : typeof v === 'object' && 'value' in (v as object) ? (v as { value: unknown }).value : v);

/**
 * Cloud KMS KEK (spec 12.1). `keyName` is `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>`. Every call carries the
 * AAD and CRC32C checksums, and the response checksums are verified (Google's integrity guidance). Errors are rethrown
 * without the library's message (it can carry resource names); `SecretBox` turns any of them into 503 `not_ready`.
 */
export class KmsKekProvider implements KekProvider {
  readonly kind = 'gcp-kms' as const;
  readonly #client: KmsClientLike;

  constructor(readonly keyName: string, client?: KmsClientLike) {
    this.#client = client ?? (new KeyManagementServiceClient() as unknown as KmsClientLike);
  }

  async wrap(dek: Buffer, aad: Buffer): Promise<WrappedDek> {
    let res: Record<string, any>;
    try {
      [res] = await this.#client.encrypt({
        name: this.keyName,
        plaintext: dek,
        additionalAuthenticatedData: aad,
        plaintextCrc32c: { value: crc32c(dek) },
        additionalAuthenticatedDataCrc32c: { value: crc32c(aad) },
      });
    } catch {
      throw new Error('kms encrypt failed');
    }
    const ct = asBuffer(res.ciphertext);
    if (!res.verifiedPlaintextCrc32c || !res.verifiedAdditionalAuthenticatedDataCrc32c || num(res.ciphertextCrc32c) !== crc32c(ct)) {
      throw new Error('kms encrypt integrity check failed');
    }
    const name = typeof res.name === 'string' ? res.name : '';
    if (!name.startsWith(`${this.keyName}/cryptoKeyVersions/`)) throw new Error('kms encrypt returned an unexpected key');
    return { wrapped: ct, kekName: name };
  }

  async unwrap(wrapped: Buffer, aad: Buffer, kekName: string): Promise<Buffer> {
    if (!kekName.startsWith(`${this.keyName}/`)) throw new Error('kms: the DEK was not wrapped by the configured key');
    let res: Record<string, any>;
    try {
      [res] = await this.#client.decrypt({
        name: this.keyName,
        ciphertext: wrapped,
        additionalAuthenticatedData: aad,
        ciphertextCrc32c: { value: crc32c(wrapped) },
        additionalAuthenticatedDataCrc32c: { value: crc32c(aad) },
      });
    } catch {
      throw new Error('kms decrypt failed');
    }
    const pt = asBuffer(res.plaintext);
    if (num(res.plaintextCrc32c) !== crc32c(pt)) {
      pt.fill(0);
      throw new Error('kms decrypt integrity check failed');
    }
    return pt;
  }

  /**
   * The key version `wrap` would stamp now. Only `roles/cloudkms.cryptoKeyEncrypterDecrypter` is granted (no
   * `cryptoKeys.get`), so the primary version is read from the `name` of an encrypt response: a one-byte probe, nothing
   * stored, never cached (a cached value would go stale when the key rotates).
   */
  async primaryName(): Promise<string> {
    return (await this.wrap(Buffer.from([0]), Buffer.from('wb:kek-probe', 'utf8'))).kekName;
  }
}
