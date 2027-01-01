import { LoginBrandingLimiter } from './login-branding.limiter';

describe('[security] login branding limiter', () => {
  test('one address is throttled at its limit and refills; another address is unaffected', () => {
    const l = new LoginBrandingLimiter({ perIp: 3, global: 100 });
    let t = 0;
    l.now = () => t;
    expect([1, 2, 3].map(() => l.take('10.0.0.1'))).toEqual([null, null, null]);
    expect(l.take('10.0.0.1')).toBeGreaterThanOrEqual(1);
    expect(l.take('10.0.0.2')).toBeNull();
    t = 21_000; // 3/min refills one token in 20 s
    expect(l.take('10.0.0.1')).toBeNull();
  });
  test('the global bucket stops many addresses, and a refused call spends nothing', () => {
    const l = new LoginBrandingLimiter({ perIp: 10, global: 2 });
    l.now = () => 0;
    expect(l.take('10.0.0.1')).toBeNull();
    expect(l.take('10.0.0.2')).toBeNull();
    expect(l.take('10.0.0.3')).toBeGreaterThanOrEqual(1);
  });
  test('an IPv6 /64 shares one bucket', () => {
    const l = new LoginBrandingLimiter({ perIp: 1, global: 100 });
    l.now = () => 0;
    expect(l.take('2001:db8:1:2::1')).toBeNull();
    expect(l.take('2001:db8:1:2:ffff::9')).toBeGreaterThanOrEqual(1);
  });
});
