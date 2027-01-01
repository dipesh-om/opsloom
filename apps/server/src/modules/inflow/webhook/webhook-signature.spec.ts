import { createHmac } from 'node:crypto';
import type { WebhookSignatureConfig } from '@wb/types';
import { verifyConfigured, verifyDefault } from './webhook-signature';

const body = Buffer.from(JSON.stringify({ name: 'INV-1', amount: 100 }));
const NOW = 1_800_000_000_000;
const mac = (secret: string, data: Buffer | string, alg = 'sha256') => createHmac(alg, secret).update(data);
const cfg = (over: Partial<WebhookSignatureConfig> = {}): WebhookSignatureConfig => ({ scheme: 'hmac', header: 'x-frappe-webhook-signature', algorithm: 'sha256', encoding: 'base64', ...over });
const hdrs = (h: Record<string, string>) => (name: string) => h[name];

describe('[inflow] webhook signature schemes (CE-I2)', () => {
  test('Frappe: base64 HMAC-SHA256 of the body in X-Frappe-Webhook-Signature verifies', () => {
    const sig = mac('s3cret', body).digest('base64');
    expect(verifyConfigured(body, hdrs({ 'x-frappe-webhook-signature': sig }), cfg(), ['s3cret'], NOW)).toBe(true);
  });

  test('hex with a prefix, and sha512', () => {
    const c = cfg({ header: 'x-sig', encoding: 'hex', algorithm: 'sha512', prefix: 'sha512=' });
    const sig = `sha512=${mac('k', body, 'sha512').digest('hex')}`;
    expect(verifyConfigured(body, hdrs({ 'x-sig': sig }), c, ['k'], NOW)).toBe(true);
    expect(verifyConfigured(body, hdrs({ 'x-sig': sig.slice(7) }), c, ['k'], NOW)).toBe(false); // prefix missing
  });

  test('a wrong secret, a wrong body, a missing header and malformed values are refused', () => {
    const sig = mac('s3cret', body).digest('base64');
    const h = hdrs({ 'x-frappe-webhook-signature': sig });
    expect(verifyConfigured(body, h, cfg(), ['other'], NOW)).toBe(false);
    expect(verifyConfigured(Buffer.from('{}'), h, cfg(), ['s3cret'], NOW)).toBe(false);
    expect(verifyConfigured(body, hdrs({}), cfg(), ['s3cret'], NOW)).toBe(false);
    for (const bad of ['', '!!!', sig.slice(0, -4), `${sig}AAAA`, mac('s3cret', body).digest('hex')]) {
      expect(verifyConfigured(body, hdrs({ 'x-frappe-webhook-signature': bad }), cfg(), ['s3cret'], NOW)).toBe(false);
    }
    expect(verifyConfigured(body, h, cfg(), [], NOW)).toBe(false);
  });

  test('current and previous secret: either verifies', () => {
    const old = hdrs({ 'x-frappe-webhook-signature': mac('old-secret', body).digest('base64') });
    expect(verifyConfigured(body, old, cfg(), ['new-secret', 'old-secret'], NOW)).toBe(true);
    expect(verifyConfigured(body, old, cfg(), ['new-secret'], NOW)).toBe(false);
  });

  describe('signed timestamp (replay window)', () => {
    const c = cfg({ header: 'x-sig', timestampHeader: 'x-ts', encoding: 'hex', toleranceSeconds: 300 });
    const signed = (ts: string, secret = 'k') => hdrs({ 'x-ts': ts, 'x-sig': mac(secret, `${ts}.${body.toString('utf8')}`).digest('hex') });
    const sec = String(NOW / 1000);

    test('a fresh timestamp verifies, in seconds or milliseconds', () => {
      expect(verifyConfigured(body, signed(sec), c, ['k'], NOW)).toBe(true);
      expect(verifyConfigured(body, signed(String(NOW)), c, ['k'], NOW)).toBe(true);
    });

    test('a replay outside the window is refused, even with a valid MAC', () => {
      expect(verifyConfigured(body, signed(String(NOW / 1000 - 301)), c, ['k'], NOW)).toBe(false);
      expect(verifyConfigured(body, signed(String(NOW / 1000 + 301)), c, ['k'], NOW)).toBe(false);
    });

    test('a changed timestamp breaks the MAC; a missing or non-numeric one is refused', () => {
      const h = signed(sec);
      expect(verifyConfigured(body, hdrs({ 'x-sig': h('x-sig')!, 'x-ts': String(NOW / 1000 - 1) }), c, ['k'], NOW)).toBe(false);
      expect(verifyConfigured(body, hdrs({ 'x-sig': h('x-sig')! }), c, ['k'], NOW)).toBe(false);
      expect(verifyConfigured(body, signed('abc'), c, ['k'], NOW)).toBe(false);
    });
  });

  test('the default scheme still verifies sha256=<hex> and accepts the previous secret', () => {
    const good = `sha256=${mac('new', body).digest('hex')}`;
    expect(verifyDefault(body, good, ['new'])).toBe(true);
    expect(verifyDefault(body, `sha256=${mac('old', body).digest('hex')}`, ['new', 'old'])).toBe(true);
    expect(verifyDefault(body, good, ['other'])).toBe(false);
    expect(verifyDefault(body, 'sha256=zz', ['new'])).toBe(false);
    expect(verifyDefault(body, good, [])).toBe(false);
  });
});
