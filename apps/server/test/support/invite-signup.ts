import { createHash, randomBytes } from 'node:crypto';
import { adminSql } from './db';

const WS = 'acacacac-0000-0000-0000-000000000001'; // Acme Field Services (seed)
const INVITER = '33333333-3333-3333-3333-333333333333'; // carol

/**
 * Sign-up is by invitation only: a pending invitation for `email` in the seeded workspace, and its token (the
 * `x-invite-token` header of `POST /v1/auth/sign-up/email`). Remove with `deleteInvites`.
 */
export async function seedInvite(email: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await adminSql(
    `insert into public.workspace_invitations (workspace_id, email, role, role_keys, attributes, token_hash, invited_by, expires_at)
     values ($1, $2, 'member', '{}', '{}', $3, $4, now() + interval '7 days')`,
    [WS, email, createHash('sha256').update(token).digest('hex'), INVITER],
  );
  return token;
}

export const deleteInvites = (emails: string[]): Promise<unknown> =>
  adminSql('delete from public.workspace_invitations where email = any($1::text[])', [emails]);
