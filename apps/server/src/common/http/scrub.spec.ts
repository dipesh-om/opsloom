import { capJson, scrubSecret, secretNeedles } from './scrub';

// Ported from v2 main:packages/core/src/server/integrations/integrations.test.ts (scrubbing assertions of
// "executor: the secret is scrubbed …") plus Track N Task 8b. The executor-level cases move to Track O.

describe('[security] secret scrubbing', () => {
  test('plain, URL-encoded and basic base64 forms are scrubbed in keys and values recursively', () => {
    const n = secretNeedles('p@ss word', { basicUsername: 'u' });
    expect(scrubSecret({ 'p@ss word': ['x p%40ss%20word', Buffer.from('u:p@ss word').toString('base64')] }, n)).toEqual({ '•••': ['x •••', '•••'] });
  });

  test('secrets shorter than 4 characters are not scrubbed', () => {
    expect(secretNeedles('abc')).toEqual([]);
    expect(secretNeedles(null)).toEqual([]);
    expect(secretNeedles('')).toEqual([]);
  });

  test('the form-encoded secret an api_key_query URL carries is scrubbed too', () => {
    const secret = "a b~!'()*c";
    const url = new URL('https://api.example.com/x');
    url.searchParams.set('key', secret);
    expect(url.toString()).toContain('a+b%7E%21%27%28%29*c');
    expect(scrubSecret({ location: url.toString() }, secretNeedles(secret))).toEqual({ location: 'https://api.example.com/x?key=•••' });
  });

  test('needles are tried longest first', () => {
    const n = secretNeedles('p@ss word', { basicUsername: 'u' });
    expect([...n].sort((a, b) => b.length - a.length)).toEqual(n);
  });

  test('the base64 form is only added for basic auth (a basic username given)', () => {
    expect(secretNeedles('pass')).toEqual(['pass']);
    expect(secretNeedles('pass', { basicUsername: 'u' })).toContain(Buffer.from('u:pass').toString('base64'));
    expect(secretNeedles('pass', { basicUsername: '' })).toContain(Buffer.from(':pass').toString('base64'));
  });

  test('non-string leaves are kept; no needles leaves the value untouched', () => {
    expect(scrubSecret({ a: ['xsecretx'] }, ['secret'])).toEqual({ a: ['x•••x'] });
    expect(scrubSecret({ n: 1, b: true, z: null, s: 'secret' }, ['secret'])).toEqual({ n: 1, b: true, z: null, s: '•••' });
    const v = { s: 'secret' };
    expect(scrubSecret(v, [])).toBe(v);
    expect(scrubSecret('Bearer secret', ['secret'])).toBe('Bearer •••');
  });

  test('capJson truncates above the cap', () => {
    expect(capJson({ s: 'x'.repeat(70_000) }, 64 * 1024)).toEqual({ truncated: true, bytes: 70_008 });
    expect(capJson({ a: 1 }, 64 * 1024)).toEqual({ a: 1 });
    expect(capJson(undefined, 10)).toBeNull();
  });
});
