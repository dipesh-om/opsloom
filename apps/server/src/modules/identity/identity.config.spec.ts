import { identityConfig, smtpNeedsTls } from './identity.config';
import { parseEnv } from '../../config/env';
import { trustProxySetting } from './trusted-proxies';

const base = {
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/postgres',
  INTERNAL_TOKEN_SECRET: 'x'.repeat(32),
  PLATFORM_PUBLIC_URL: 'https://api.example.com',
  BUILDER_URL: 'https://app.example.com',
  OPS_URL: 'https://ops.example.com',
  ADMIN_URL: 'https://admin.example.com/',
  NODE_ENV: 'test',
};
const on = { ...base, BETTER_AUTH_SECRET: 's'.repeat(32), AUTH_DB_URL: 'postgresql://wb_auth:x@h/postgres', SMTP_URL: 'smtp://h:25', MAIL_FROM: 'no-reply@acme.example.com' };

describe('[security] config gate', () => {
  test('without the secret and database URL the env is refused with a clear message', () => {
    expect(() => parseEnv(base)).toThrow(/BETTER_AUTH_SECRET is required/);
  });
  test('set: derives issuer, origins and cookie settings from the env', () => {
    const c = identityConfig(parseEnv({ ...on, NEXT_PUBLIC_COOKIE_DOMAIN: '.example.com' }));
    expect(c).toMatchObject({
      secret: 's'.repeat(32),
      baseURL: 'https://api.example.com',
      issuer: 'https://api.example.com/v1/auth',
      trustedOrigins: ['https://app.example.com', 'https://ops.example.com', 'https://admin.example.com'],
      cookieDomain: '.example.com',
      secureCookies: true,
      mailFrom: 'no-reply@acme.example.com',
    });
  });
  test('the admin console origin is trusted (sign-in from it is not an invalid origin); unset falls back to the env default', () => {
    expect(identityConfig(parseEnv(on))?.trustedOrigins).toContain('https://admin.example.com');
    const { ADMIN_URL: _omit, ...noAdmin } = on;
    expect(identityConfig(parseEnv(noAdmin))?.trustedOrigins).toEqual(['https://app.example.com', 'https://ops.example.com', 'http://127.0.0.1:3005']);
  });
  test('http base URL: cookies are not forced Secure', () => {
    expect(identityConfig(parseEnv({ ...on, PLATFORM_PUBLIC_URL: 'http://127.0.0.1:3003' }))?.secureCookies).toBe(false);
  });
});

describe('[security] trusted proxies: Express trust proxy setting and validation', () => {
  test('default (unset or blank) is loopback only, exactly the old default', () => {
    expect(trustProxySetting(undefined)).toEqual(['127.0.0.1', '::1']);
    expect(trustProxySetting('  , ')).toEqual(['127.0.0.1', '::1']);
  });
  test('configured entries (addresses and CIDRs, IPv4 and IPv6) replace the default, trimmed', () => {
    expect(trustProxySetting('10.0.0.0/8, 192.168.1.5, fd00::/8, 2001:db8::1')).toEqual(['10.0.0.0/8', '192.168.1.5', 'fd00::/8', '2001:db8::1']);
  });
  test.each(['nope', '10.0.0.0/33', '10.0.0.1/', '::1/129', '10.0.0.0/8/8', '1.2.3', '10.0.0.0/-1'])('env validation fails on %s', (bad) => {
    expect(() => parseEnv({ ...on, IDENTITY_TRUSTED_PROXIES: `127.0.0.1,${bad}` })).toThrow(/IDENTITY_TRUSTED_PROXIES/);
    expect(() => trustProxySetting(bad)).toThrow(/invalid trusted proxy/);
  });
  test.each(['0.0.0.0/0', '::/0', '10.0.0.0/0', '10.0.0.0/00'])('a /0 range (%s) would trust every IP and is rejected, naming IDENTITY_TRUSTED_PROXIES', (bad) => {
    expect(() => parseEnv({ ...on, IDENTITY_TRUSTED_PROXIES: `127.0.0.1,${bad}` })).toThrow(/IDENTITY_TRUSTED_PROXIES has invalid entries.*\/0/);
    expect(() => trustProxySetting(bad)).toThrow(/IDENTITY_TRUSTED_PROXIES.*\/0/);
  });
  test.each(['fe80::1%eth0', 'fe80::/10%eth0', '::1%lo'])('a zone-id entry (%s) is rejected, naming IDENTITY_TRUSTED_PROXIES', (bad) => {
    expect(() => parseEnv({ ...on, IDENTITY_TRUSTED_PROXIES: `127.0.0.1,${bad}` })).toThrow(/IDENTITY_TRUSTED_PROXIES has invalid entries.*%/);
    expect(() => trustProxySetting(bad)).toThrow(/IDENTITY_TRUSTED_PROXIES.*%/);
  });
  test('valid lists parse through env validation', () => {
    expect(() => parseEnv({ ...on, IDENTITY_TRUSTED_PROXIES: '10.0.0.0/8,::1' })).not.toThrow();
    expect(() => parseEnv({ ...on, IDENTITY_TRUSTED_PROXIES: '127.0.0.1, ::1, 10.0.0.0/8, 2001:db8::/32' })).not.toThrow();
    expect(trustProxySetting('127.0.0.1, ::1, 10.0.0.0/8, 2001:db8::/32')).toEqual(['127.0.0.1', '::1', '10.0.0.0/8', '2001:db8::/32']);
  });
});

describe('[security] SMTP TLS requirement', () => {
  test.each([
    ['smtp://mail.example.com:587', true],
    ['smtp://10.0.0.5:25', true],
    ['smtps://mail.example.com:465', false],
    ['smtp://localhost:1025', false],
    ['smtp://127.0.0.1:1025', false],
    ['smtp://mailpit:1025', false],
    ['smtp://[::1]:25', false],
  ])('%s requires STARTTLS: %s', (url, need) => {
    expect(smtpNeedsTls(url)).toBe(need);
    expect(identityConfig(parseEnv({ ...on, SMTP_URL: url }))?.smtpRequireTls).toBe(need);
  });
  test('SMTP_ALLOW_PLAINTEXT=true opts out (dev Mailpit on a container address)', () => {
    expect(identityConfig(parseEnv({ ...on, SMTP_URL: 'smtp://172.18.0.5:1025', SMTP_ALLOW_PLAINTEXT: 'true' }))?.smtpRequireTls).toBe(false);
  });
});
