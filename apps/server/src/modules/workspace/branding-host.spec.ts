import { platformHostDenied } from './branding-host';

const urls = ['https://builder.flow.example.com', 'https://ops.flow.example.com/', 'https://admin.flow.example.com', undefined];

describe('[security] branding host denylist', () => {
  test('the platform hosts, their parent domain, its subdomains and a bare parent of it are denied (case, trailing dot)', () => {
    for (const h of ['builder.flow.example.com', 'OPS.flow.example.com', 'flow.example.com', 'login.flow.example.com', 'a.b.flow.example.com', 'flow.example.com.', 'example.com']) {
      expect(platformHostDenied(h, urls)).toBe(true);
    }
  });
  test('a customer domain and a lookalike suffix are allowed', () => {
    for (const h of ['login.acme.example', 'flow.example.org', 'notflow.example.com', 'xflow.example.com.evil.example']) {
      expect(platformHostDenied(h, urls)).toBe(false);
    }
  });
  test('a two-label platform host is its own parent; localhost-style hosts do not crash', () => {
    expect(platformHostDenied('app.flow.io', ['https://flow.io'])).toBe(true);
    expect(platformHostDenied('x.example', ['http://127.0.0.1:3001', 'not a url'])).toBe(false);
  });
});
