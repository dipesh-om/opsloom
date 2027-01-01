import type { SealedSecret } from './secret-box';

// The secret names the SQL wrappers build (migration 0024, as in 0002/0006/0010); the name is part of the AAD, so the
// server and the wrapper must agree on it. The integration specs seal through the wrappers and open through SecretBox,
// which fails on any disagreement.

// The SQL wrappers build the ids with `uuid::text`, which is always lower case, while an id from a request or a JWT claim
// may be upper case: every id embedded in a name is lower-cased here (and again in `secretAad`), so the name, and with
// it the AAD, is the same however the id was spelled. The free-form inflow `name` is kept verbatim.
export const connectorSecretName = (ws: string, connectorId: string): string => `connector:${ws.toLowerCase()}:${connectorId.toLowerCase()}`;
/** A named config secret (`private.set_named_secret`): connectors and inflow connections linked to the name resolve through it. */
export const namedSecretName = (ws: string, name: string): string => `named:${ws.toLowerCase()}:${name}`;
export const emailSmtpSecretName = (ws: string): string => `email-smtp:${ws.toLowerCase()}`;
export const inflowSecretName = (ws: string, name: string): string => `inflow:${ws.toLowerCase()}:${name}`;
export const paymentWebhookSecretName = (ws: string, connectorId: string, slot: 'current' | 'prev'): string =>
  `payments:webhook:${ws.toLowerCase()}:${connectorId.toLowerCase()}${slot === 'prev' ? ':prev' : ''}`;
export const paymentPrevClientSecretName = (connectorId: string): string => `payments:prev-client-secret:${connectorId.toLowerCase()}`;

/** A sensitive row value in the vault (SP-CB-01): the data cell holds `token`, this name is part of the AAD. */
export const sensitiveValueName = (ws: string, token: string): string => `sv:${ws.toLowerCase()}:${token.toLowerCase()}`;

/** A `private.sealed_secret` as the driver returns it (every field null when there is no secret). */
export interface SealedRow {
  id: string | null;
  dek_version: number | null;
  nonce: Buffer | null;
  ciphertext: Buffer | null;
}

/** The row id and sealed value of a getter's result, or null when the getter found nothing. */
export function sealedOf(row: SealedRow | undefined): { id: string; sealed: SealedSecret } | null {
  if (!row || row.id === null || row.dek_version === null || row.nonce === null || row.ciphertext === null) return null;
  return { id: row.id, sealed: { dekVersion: row.dek_version, nonce: row.nonce, ciphertext: row.ciphertext } };
}
