/**
 * The development KEK of `LocalKekProvider`: 32 bytes, hex. It is PUBLIC (it is in `.env.example` and in this repository),
 * so it protects nothing; it only lets dev and CI run without Cloud KMS. Production refuses it (env validation and
 * `LocalKekProvider`'s constructor).
 */
export const DEV_LOCAL_KEK_HEX = '77622d6465762d6f6e6c792d6c6f63616c2d6b656b2d303030303030303030ff';

/** Decodes `SECRETS_LOCAL_KEK`: 64 hex characters or standard/url-safe base64 of exactly 32 bytes. Throws without echoing the value. */
export function parseLocalKek(v: string): Buffer {
  const s = v.trim();
  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) key = Buffer.from(s, 'hex');
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) key = Buffer.from(s, 'base64');
  if (!key || key.length !== 32) throw new Error('SECRETS_LOCAL_KEK must be 32 bytes (64 hex characters or base64)');
  return key;
}

export const KMS_KEK_URI = /^gcp-kms:\/\/(projects\/[^/\s]+\/locations\/[^/\s]+\/keyRings\/[^/\s]+\/cryptoKeys\/[^/\s]+)$/;
