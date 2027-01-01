import { PlatformError } from '../errors';
import { maskUsername, relayRulesFromEnv, validateRelay } from './relay-validation';

const base = { host: 'smtp.relay-example.com', port: 587 as const, security: 'starttls' as const, from: 'Team <team@acme-example.com>' };
const prod = relayRulesFromEnv({ NODE_ENV: 'production', MAIL_FROM: 'Platform <no-reply@platform.example.org>' });
const branded = relayRulesFromEnv({ NODE_ENV: 'production', MAIL_FROM: 'Platform <no-reply@platform.example.org>', MAIL_RESERVED_BRAND_TOKENS: 'Acme, ,Globex' });
const dev = relayRulesFromEnv({ NODE_ENV: 'development', SMTP_ALLOW_PLAINTEXT: 'true' });
const field = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e instanceof PlatformError && e.code === 'validation_failed' ? (e.details as { field: string }).field : `other:${String(e)}`;
  }
  return null;
};

describe('[integrations] workspace SMTP relay validation (A7)', () => {
  test('a public host with starttls or tls passes and is normalised', () => {
    expect(validateRelay({ ...base, host: ' SMTP.Relay-Example.com ' }, prod)).toBe('smtp.relay-example.com');
    expect(validateRelay({ ...base, security: 'tls', port: 465 }, prod)).toBe('smtp.relay-example.com');
  });

  test.each([
    '127.0.0.1', '127.1', '2130706433', '0x7f.0.0.1', '0177.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.9', '169.254.169.254',
    'localhost', 'localhost.', 'mailpit', 'foo.localhost', 'metadata.google.internal', 'metadata.google.internal.', 'db.internal',
    '[::1]', '::1', '::ffff:127.0.0.1', 'a..b.com', 'a b.com', 'host/path', 'user@host.com', 'host:25',
  ])('refuses the host %s in production', (host) => {
    expect(field(() => validateRelay({ ...base, host }, prod))).toBe('host');
  });

  test('the dev sink is allowed by the explicit flag only, never by its name', () => {
    expect(field(() => validateRelay({ ...base, host: 'mailpit', security: 'plain-local', port: 2525 }, prod))).toBe('security');
    expect(field(() => validateRelay({ ...base, host: 'mailpit', port: 2525 }, relayRulesFromEnv({ NODE_ENV: 'development' })))).toBe('host');
    expect(validateRelay({ ...base, host: 'mailpit', security: 'plain-local', port: 2525 }, dev)).toBe('mailpit');
    // the flag does nothing in production
    expect(field(() => validateRelay({ ...base, host: 'localhost', security: 'plain-local' }, relayRulesFromEnv({ NODE_ENV: 'production', SMTP_ALLOW_PLAINTEXT: 'true' })))).toBe('security');
    expect(field(() => validateRelay({ ...base, host: '127.0.0.1' }, relayRulesFromEnv({ NODE_ENV: 'production', SMTP_ALLOW_PLAINTEXT: 'true' })))).toBe('host');
  });

  test('plain-local is refused for a public host too in production', () => {
    expect(field(() => validateRelay({ ...base, security: 'plain-local' }, prod))).toBe('security');
  });

  test('the From address must be a mailbox, not on the deployment domain, not a platform brand', () => {
    expect(field(() => validateRelay({ ...base, from: 'not an address' }, prod))).toBe('from');
    expect(field(() => validateRelay({ ...base, from: 'a@b.com\r\nBcc: x@y.com' }, prod))).toBe('from');
    expect(field(() => validateRelay({ ...base, from: 'no-reply@platform.example.org' }, prod))).toBe('from');
    expect(field(() => validateRelay({ ...base, from: 'x <a@mail.platform.example.org>' }, prod))).toBe('from');
    expect(field(() => validateRelay({ ...base, from: 'billing@globex.example.com' }, branded))).toBe('from');
    expect(validateRelay({ ...base, from: 'a@platform.example.org.acme.com' }, prod)).toBe('smtp.relay-example.com');
  });

  test('a From display name with a reserved brand token is refused', () => {
    expect(branded.reservedBrandTokens).toEqual(['acme', 'globex']);
    expect(field(() => validateRelay({ ...base, from: 'Acme Billing <billing@other-example.com>' }, branded))).toBe('from');
    expect(field(() => validateRelay({ ...base, from: 'billing@acme.example.com' }, branded))).toBe('from');
    expect(validateRelay({ ...base, from: 'Billing <billing@other-example.com>' }, branded)).toBe('smtp.relay-example.com');
  });

  test('no token is reserved by default', () => {
    expect(prod.reservedBrandTokens).toEqual([]);
    expect(validateRelay({ ...base, from: 'Acme Billing <billing@acme.example.com>' }, prod)).toBe('smtp.relay-example.com');
  });

  test('the display name is checked too, and so is the parent of the deployment domain', () => {
    expect(field(() => validateRelay({ ...base, from: 'Globex Billing <billing@acme-example.com>' }, branded))).toBe('from');
    expect(field(() => validateRelay({ ...base, from: '"G l o b e x" <billing@acme-example.com>' }, branded))).toBe('from');
    expect(field(() => validateRelay({ ...base, from: 'Example Team <billing@acme-example.com>' }, prod))).toBe('from');
    const sub = relayRulesFromEnv({ NODE_ENV: 'production', MAIL_FROM: 'no-reply@notify.example.org' });
    expect(field(() => validateRelay({ ...base, from: 'x@example.org' }, sub))).toBe('from');
    expect(field(() => validateRelay({ ...base, from: 'x@notify.example.org' }, sub))).toBe('from');
    expect(validateRelay({ ...base, from: 'Acme <x@acme-example.com>' }, sub)).toBe('smtp.relay-example.com');
  });

  test('in production an unset or invalid MAIL_FROM refuses instead of skipping the check', () => {
    for (const MAIL_FROM of [undefined, '', 'not an address']) {
      expect(() => validateRelay(base, relayRulesFromEnv({ NODE_ENV: 'production', MAIL_FROM }))).toThrow(expect.objectContaining({ code: 'not_ready' }));
    }
    expect(validateRelay(base, relayRulesFromEnv({ NODE_ENV: 'development' }))).toBe('smtp.relay-example.com');
  });

  test('the username is masked and its length is not given away', () => {
    expect(maskUsername('AKIAIOSFODNN7EXAMPLE')).toBe('AK•••');
    expect(maskUsername('ab')).toBe('•••');
    expect(maskUsername(null)).toBeNull();
  });
});
