import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { crc32c } from './crc32c';
import type { KmsClientLike } from './kms-kek.provider';

/** In-memory Cloud KMS stand-in for tests (AES-GCM with the AAD, version stamping, CRC32C fields, an outage switch). */
export class FakeKms implements KmsClientLike {
  readonly versions: Buffer[] = [randomBytes(32)];
  primary = 1;
  down = false;
  calls = { encrypt: 0, decrypt: 0 };
  /** Mutations tests apply to the response. */
  corruptCrc = false;

  constructor(readonly keyName = 'projects/p/locations/l/keyRings/r/cryptoKeys/k') {}

  rotate(): void {
    this.versions.push(randomBytes(32));
    this.primary = this.versions.length;
  }

  #check(): void {
    if (this.down) throw new Error('UNAVAILABLE: connect ECONNREFUSED projects/p/secret-detail');
  }

  async encrypt(req: Record<string, unknown>): Promise<[Record<string, any>]> {
    this.calls.encrypt++;
    this.#check();
    const pt = req.plaintext as Buffer;
    const aad = req.additionalAuthenticatedData as Buffer;
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.versions[this.primary - 1]!, nonce);
    c.setAAD(aad);
    const ct = Buffer.concat([Buffer.from([this.primary]), nonce, c.update(pt), c.final(), c.getAuthTag()]);
    return [
      {
        name: `${this.keyName}/cryptoKeyVersions/${this.primary}`,
        ciphertext: ct,
        ciphertextCrc32c: { value: String(crc32c(ct) + (this.corruptCrc ? 1 : 0)) },
        verifiedPlaintextCrc32c: (req.plaintextCrc32c as { value: number }).value === crc32c(pt),
        verifiedAdditionalAuthenticatedDataCrc32c: (req.additionalAuthenticatedDataCrc32c as { value: number }).value === crc32c(aad),
      },
    ];
  }

  async decrypt(req: Record<string, unknown>): Promise<[Record<string, any>]> {
    this.calls.decrypt++;
    this.#check();
    const ct = req.ciphertext as Buffer;
    const key = this.versions[ct[0]! - 1];
    if (!key) throw new Error('INVALID_ARGUMENT: decryption failed');
    const d = createDecipheriv('aes-256-gcm', key, ct.subarray(1, 13));
    d.setAAD(req.additionalAuthenticatedData as Buffer);
    d.setAuthTag(ct.subarray(ct.length - 16));
    let pt: Buffer;
    try {
      pt = Buffer.concat([d.update(ct.subarray(13, ct.length - 16)), d.final()]);
    } catch {
      throw new Error('INVALID_ARGUMENT: decryption failed');
    }
    return [{ plaintext: pt, plaintextCrc32c: { value: String(crc32c(pt) + (this.corruptCrc ? 1 : 0)) } }];
  }
}
