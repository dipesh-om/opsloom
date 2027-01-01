import { MAGIC_LINK_EXPIRES_IN_S, nameFromEmail, PASSWORD_MIN, RATE_LIMIT, rateLimitRules } from './auth';

describe('[security] auth options', () => {
  test('token reads (/get-session, /token, /jwks) are not rate limited, credential routes keep 10/min', () => {
    const r = rateLimitRules();
    for (const p of ['/get-session', '/token', '/jwks']) expect(r[p]).toBe(false);
    for (const p of ['/sign-in/*', '/sign-up/*', '/request-password-reset', '/magic-link/*', '/send-verification-email']) expect(r[p]).toEqual({ window: 60, max: 10 });
    expect(RATE_LIMIT).toEqual({ window: 60, max: 10 });
  });
  test('magic link lives an hour, password minimum is 10', () => {
    expect(MAGIC_LINK_EXPIRES_IN_S).toBe(3600);
    expect(PASSWORD_MIN).toBe(10);
  });
  test('a new account without a name is named after the address local part', () => {
    expect(nameFromEmail('jane.doe@example.com')).toBe('jane.doe');
    expect(nameFromEmail('@odd')).toBe('@odd');
  });
});
