import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DEV_LOCAL_KEK_HEX } from '../../src/common/secrets/local-key';
import { dekAad } from '../../src/common/secrets/kek-provider';
import { LocalKekProvider } from '../../src/common/secrets/local-kek.provider';
import { secretAad } from '../../src/common/secrets/secret-box';
import { adminSql } from './db';

/**
 * Test-side view of `private.secrets` (spec 12): the database only holds ciphertext, so the specs that used to read
 * `vault.decrypted_secrets` decrypt with the dev local KEK (the server's default outside production) and the same AAD.
 */
const kek = new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'test');

interface Row {
  workspace_id: string;
  id: string;
  name: string;
  dek_version: number;
  nonce: Buffer;
  ciphertext: Buffer;
}

async function dekOf(ws: string, version: number): Promise<Buffer> {
  const [k] = await adminSql<{ wrapped_dek: Buffer; kek_name: string }>(`select wrapped_dek, kek_name from private.workspace_keys where workspace_id = $1 and version = $2`, [ws, version]);
  if (!k) throw new Error(`no DEK ${version} for ${ws}`);
  return kek.unwrap(k.wrapped_dek, dekAad(ws, version), k.kek_name);
}

async function rowOf(name: string): Promise<Row | undefined> {
  return (await adminSql<Row>(`select workspace_id, id, name, dek_version, nonce, ciphertext from private.secrets where name = $1`, [name]))[0];
}

/** The decrypted value of the secret called `name`, or null when there is none. */
export async function readSecret(name: string): Promise<string | null> {
  const r = await rowOf(name);
  if (!r) return null;
  const d = createDecipheriv('aes-256-gcm', await dekOf(r.workspace_id, r.dek_version), r.nonce);
  d.setAAD(secretAad(r.workspace_id, r.name, r.id));
  d.setAuthTag(r.ciphertext.subarray(r.ciphertext.length - 16));
  return Buffer.concat([d.update(r.ciphertext.subarray(0, r.ciphertext.length - 16)), d.final()]).toString('utf8');
}

/** Replaces the plaintext of an existing secret in place (same row id, same DEK), the way `vault.update_secret` did. */
export async function rewriteSecret(name: string, plaintext: string): Promise<void> {
  const r = await rowOf(name);
  if (!r) throw new Error(`no secret ${name}`);
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', await dekOf(r.workspace_id, r.dek_version), nonce);
  c.setAAD(secretAad(r.workspace_id, r.name, r.id));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final(), c.getAuthTag()]);
  await adminSql(`update private.secrets set nonce = $2, ciphertext = $3 where workspace_id = $1 and id = $4`, [r.workspace_id, nonce, ct, r.id]);
}

/** How many secrets have a name matching the SQL `like` pattern. */
export async function secretCount(like: string): Promise<number> {
  return (await adminSql<{ n: number }>(`select count(*)::int n from private.secrets where name like $1`, [like]))[0]!.n;
}

/** Deletes the secrets whose name matches (test cleanup; the DEK rows stay). */
export async function deleteSecrets(like: string): Promise<void> {
  await adminSql(`delete from private.secrets where name like $1`, [like]);
}
