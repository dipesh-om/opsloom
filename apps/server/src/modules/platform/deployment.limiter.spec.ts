import { DeploymentLimiter } from './deployment.limiter';

describe('[security] deployment role limiter', () => {
  test('one address is throttled at its limit and refills; another address is unaffected', () => {
    const l = new DeploymentLimiter({ perIp: 3 });
    let t = 0;
    l.now = () => t;
    expect([1, 2, 3].map(() => l.take('10.0.0.1'))).toEqual([null, null, null]);
    expect(l.take('10.0.0.1')).toBeGreaterThanOrEqual(1);
    expect(l.take('10.0.0.2')).toBeNull();
    t = 21_000;
    expect(l.take('10.0.0.1')).toBeNull();
  });
  test('the default is 60 a minute per address', () => {
    const l = new DeploymentLimiter();
    l.now = () => 0;
    for (let i = 0; i < 60; i++) expect(l.take('10.0.0.9')).toBeNull();
    expect(l.take('10.0.0.9')).not.toBeNull();
  });
});
