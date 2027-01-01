import { createHash } from 'node:crypto';
import { hashInviteToken, isInviteToken, invitationState, newInviteToken, redactInviteTokens } from './invite-token';

describe('[tenancy] invitation tokens and state', () => {
  test('token is 64 hex chars; only the sha256 is kept', () => {
    const t = newInviteToken();
    expect(t.token).toMatch(/^[0-9a-f]{64}$/);
    expect(t.hash).toBe(createHash('sha256').update(t.token).digest('hex'));
    expect(newInviteToken().token).not.toBe(t.token);
  });

  test('state precedence: accepted > revoked > expired > pending', () => {
    const base = { acceptedAt: null, revokedAt: null, expiresAt: '2026-10-04T00:00:00Z' };
    expect(invitationState(base, new Date('2026-10-01'))).toBe('pending');
    expect(invitationState(base, new Date('2026-10-05'))).toBe('expired');
    expect(invitationState({ ...base, revokedAt: 'x' }, new Date('2026-10-05'))).toBe('revoked');
    expect(invitationState({ ...base, acceptedAt: 'x', revokedAt: 'x' }, new Date())).toBe('accepted');
  });

  test('expiry is exclusive: at expires_at the invitation is expired', () => {
    expect(invitationState({ acceptedAt: null, revokedAt: null, expiresAt: '2026-10-04T00:00:00Z' }, new Date('2026-10-04T00:00:00Z'))).toBe('expired');
  });

  test('token format check and hash helper', () => {
    const t = newInviteToken();
    expect(isInviteToken(t.token)).toBe(true);
    expect(isInviteToken(t.token.toUpperCase())).toBe(false);
    expect(isInviteToken('abc')).toBe(false);
    expect(hashInviteToken(t.token)).toBe(t.hash);
  });
});

describe('[tenancy] invitation tokens never reach the request log', () => {
  test('redactInviteTokens masks the token segment of the public routes and keeps invitation ids', () => {
    const t = newInviteToken().token;
    const id = '0190f0a4-1b2c-7d3e-8f40-123456789abc';
    expect(redactInviteTokens(`/v1/invitations/${t}`)).toBe('/v1/invitations/[redacted]');
    expect(redactInviteTokens(`/V1/Invitations/${t}/accept?x=1`)).toBe('/V1/Invitations/[redacted]/accept?x=1');
    expect(redactInviteTokens(`/v1/workspaces/w/invitations/${id}/resend`)).toBe(`/v1/workspaces/w/invitations/${id}/resend`);
    expect(redactInviteTokens('/v1/invitations/not-a-token')).toBe('/v1/invitations/[redacted]');
  });
});
