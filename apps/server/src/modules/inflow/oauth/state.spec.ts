import { createHmac } from 'node:crypto';
import { signLaunch, signState, verifyLaunch, verifyState, type LaunchPayload, type StatePayload } from './state';

const SECRET = 'state-test-secret-0123456789abcdefghij';
const NOW = new Date('2026-09-30T10:00:00Z');
const payload = (over: Partial<StatePayload> = {}): StatePayload => ({
  c: '00000000-0000-4000-8000-0000000000c1',
  w: '00000000-0000-4000-8000-0000000000a1',
  u: '00000000-0000-4000-8000-0000000000b1',
  p: 'google',
  n: 'nonce-1',
  b: 'binding-hash',
  exp: Math.floor(NOW.getTime() / 1000) + 600,
  ...over,
});
const codeOf = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return null;
};

describe('[inflow] OAuth state', () => {
  test('round trip; tampered signature, expired exp and other provider → invalid_state', () => {
    const s = signState(payload(), SECRET);
    expect(verifyState(s, SECRET, NOW)).toMatchObject({ c: payload().c, p: 'google', n: 'nonce-1' });
    expect(() => verifyState(s.slice(0, -2) + 'xx', SECRET, NOW)).toThrow('invalid_state');
    expect(() => verifyState(s, SECRET, new Date(NOW.getTime() + 601_000))).toThrow('invalid_state');
    expect(() => verifyState(s, 'another-secret-0123456789abcdefghijkl', NOW)).toThrow('invalid_state');
    expect(codeOf(() => verifyState(s, 'another-secret-0123456789abcdefghijkl', NOW))).toBe('invalid_state');
  });

  test('a payload re-signed with another provider verifies only for the provider the caller expects', () => {
    const s = signState(payload({ p: 'hubspot' }), SECRET);
    expect(() => verifyState(s, SECRET, NOW, 'google')).toThrow('invalid_state');
    expect(verifyState(s, SECRET, NOW, 'hubspot').p).toBe('hubspot');
  });

  test('malformed input never throws anything but invalid_state', () => {
    for (const bad of ['', 'abc', 'a.b', '.', 'a.b.c', `${Buffer.from('not json').toString('base64url')}.${Buffer.from('x').toString('base64url')}`]) {
      expect(codeOf(() => verifyState(bad, SECRET, NOW))).toBe('invalid_state');
    }
    // a correctly signed body of the wrong shape
    const body = Buffer.from(JSON.stringify({ c: 1 })).toString('base64url');
    const forged = signState({ ...payload() }, SECRET);
    expect(codeOf(() => verifyState(`${body}.${forged.split('.')[1]}`, SECRET, NOW))).toBe('invalid_state');
  });

  test('the signature is over the body: swapping the body of another state fails', () => {
    const a = signState(payload({ n: 'a' }), SECRET);
    const b = signState(payload({ n: 'b' }), SECRET);
    expect(codeOf(() => verifyState(`${a.split('.')[0]}.${b.split('.')[1]}`, SECRET, NOW))).toBe('invalid_state');
  });
});

describe('[inflow] OAuth launch token', () => {
  const launch = (over: Partial<LaunchPayload> = {}): LaunchPayload => ({ p: 'google', b: 'binding', to: 'https://accounts.example/auth?x=1', exp: Math.floor(NOW.getTime() / 1000) + 120, ...over });

  test('round-trips', () => {
    expect(verifyLaunch(signLaunch(launch(), SECRET), SECRET, 'google', NOW)).toEqual(launch());
  });

  test('tampered, expired, wrong provider, wrong secret and a signed state are all invalid_state', () => {
    const good = signLaunch(launch(), SECRET);
    const [body, sig] = good.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify(launch({ to: 'https://evil.example/' }))).toString('base64url');
    for (const bad of [`${forged}.${sig}`, `${body}.${sig.slice(0, -2)}xx`, signLaunch(launch({ exp: 1 }), SECRET), good + 'x', '', 'a.b.c']) {
      expect(codeOf(() => verifyLaunch(bad, SECRET, 'google', NOW))).toBe('invalid_state');
    }
    expect(codeOf(() => verifyLaunch(good, SECRET, 'other', NOW))).toBe('invalid_state');
    expect(codeOf(() => verifyLaunch(good, 'x'.repeat(40), 'google', NOW))).toBe('invalid_state');
    expect(codeOf(() => verifyLaunch(signState(payload(), SECRET), SECRET, 'google', NOW))).toBe('invalid_state');
    expect(codeOf(() => verifyLaunch(undefined, SECRET, 'google', NOW))).toBe('invalid_state');
  });
});

describe('[security] OAuth state domain separation (FF4)', () => {
  const OTHER = 'internal-token-secret-0123456789abcdefgh';
  test('a state signed with another secret (the internal one) does not verify, and the reverse', () => {
    expect(() => verifyState(signState(payload(), OTHER), SECRET, NOW)).toThrow('invalid_state');
    expect(() => verifyState(signState(payload(), SECRET), OTHER, NOW)).toThrow('invalid_state');
  });
  test('the state MAC is domain-tagged: a bare HMAC of the body (what any other HMAC user of the same key could mint) is refused', () => {
    const body = Buffer.from(JSON.stringify(payload())).toString('base64url');
    const bare = `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
    expect(() => verifyState(bare, SECRET, NOW)).toThrow('invalid_state');
  });
  test('a state is not a launch token and a launch token is not a state, even under one secret', () => {
    expect(() => verifyLaunch(signState(payload(), SECRET), SECRET, 'google', NOW)).toThrow('invalid_state');
  });
});
