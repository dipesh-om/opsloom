import { maskDeep, maskedIn, maskUrl, uuidsIn } from './export-mask';
import { MASK } from './mask-secret-keys';

describe('[engine] export masking', () => {
  test('URLs: userinfo, query values, token-like path segments and fragments are masked; plain URLs are kept', () => {
    expect(maskUrl('https://example.test/h')).toBe('https://example.test/h');
    expect(maskUrl('https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX')).toBe('https://hooks.slack.com/services/T000/B000/•••');
    expect(maskUrl('https://u:p@api.test/x?token=abc&page=2#frag')).toBe('https://•••@api.test/x?token=•••&page=2#frag');
    expect(maskUrl('https://{{host}}/x?t=1')).toBe('https://{{host}}/x?t=1');
    expect(maskUrl('not a url')).toBe('not a url');
  });
  test('header name/value lists mask the value by the header name', () => {
    expect(maskDeep({ headers: [{ name: 'Authorization', value: 'Bearer abc' }, { name: 'Accept', value: 'json' }] }, true)).toEqual({
      headers: [{ name: 'Authorization', value: '•••' }, { name: 'Accept', value: 'json' }],
    });
  });
  test('bag keys (accessKey, key, dsn, connectionString) are masked in a bag, not in a structure', () => {
    expect(maskDeep({ accessKey: 'a', key: 'k', dsn: 'd', connectionString: 'c', title: 't' }, true)).toEqual({ accessKey: '•••', key: '•••', dsn: '•••', connectionString: '•••', title: 't' });
    expect(maskDeep({ key: 'c1', apiKey: 'x' }, false)).toEqual({ key: 'c1', apiKey: '•••' });
  });
  test('maskedIn finds masked values and partly masked URLs; uuidsIn finds ids', () => {
    expect(maskedIn({ a: { b: '•••' }, u: ['x', 'https://h/•••'], c: 'ok' })).toEqual(['a.b', 'u.1']);
    expect(uuidsIn({ x: [{ id: '0190a1b2-aaaa-7bbb-8ccc-0123456789ab' }], y: 'no' })).toEqual(['x.0.id']);
  });

  test('review cases: header maps, templated and non-http URLs, bearer text, {key,value} header lists, deep masks', () => {
    const h = maskDeep({ headers: { 'Ocp-Apim-Subscription-Key': 'abc123', 'x-functions-key': 'fk', Accept: 'json' } }, true) as { headers: Record<string, string> };
    expect(h.headers).toEqual({ 'Ocp-Apim-Subscription-Key': MASK, 'x-functions-key': MASK, Accept: 'json' });
    expect(maskUrl('https://api.x.com/send?api_key=sk_live_abc&to={{row.phone}}')).toBe(`https://api.x.com/send?api_key=${MASK}&to={{row.phone}}`);
    expect(maskUrl('postgres://admin:hunter2@db.internal/app')).toBe(`postgres://${MASK}@db.internal/app`);
    expect(maskUrl('https://api.telegram.org/bot123456789:AAHxxxxxxxxxxxxxxxxxxxx/sendMessage')).toBe(`https://api.telegram.org/${MASK}/sendMessage`);
    expect(maskUrl('Authorization: Bearer sk_live_123 ok')).toBe(`Authorization: Bearer ${MASK} ok`);
    expect(maskDeep([{ key: 'Authorization', value: 'Bearer zzz' }, { key: 'Accept', value: 'json' }], true)).toEqual([{ key: 'Authorization', value: MASK }, { key: 'Accept', value: 'json' }]);
    expect(maskDeep({ accessKeyId: 'AKIA1' }, true)).toEqual({ accessKeyId: MASK });
    let deep: unknown = 'x';
    for (let i = 0; i < 18; i++) deep = { a: deep };
    expect(maskedIn({ wrap: { config: maskDeep(deep, true) } }).length).toBe(1);
  });

  test('ordinary text and URLs are left alone (they must survive a round trip and publish)', () => {
    for (const ok of [
      'Basic salary is due on the 1st',
      'Token of appreciation',
      'Bearer of good news',
      'https://example.test/docs/getting-started-with-your-account-setup?page=2&sort=name&lang=en',
      'https://example.test/search?q=hello+world&limit=20',
      'Please see https://example.test/help/how-to-reset-a-password for details',
    ]) expect(maskUrl(ok)).toBe(ok);
    const fixture = { config: { title: 'Basic salary review', url: 'https://example.test/reports/quarterly-compensation-review?year=2026', note: 'Token of thanks' } };
    expect(maskDeep(fixture, true)).toEqual(fixture);
    expect(maskedIn(maskDeep(fixture, true))).toEqual([]);
    // credential-shaped values still go
    expect(maskUrl('Authorization: Basic dXNlcjpwYXNzd29yZDEyMzQ1')).toBe(`Authorization: Basic ${MASK}`);
    expect(maskUrl('https://example.test/cb?next=/home&code=abc')).toBe(`https://example.test/cb?next=/home&code=${MASK}`);
  });

  test('fragments are masked only when token-like; query keys match as whole words', () => {
    expect(maskUrl('https://example.test/docs#section-2')).toBe('https://example.test/docs#section-2');
    expect(maskUrl('https://example.test/docs#install')).toBe('https://example.test/docs#install');
    expect(maskUrl('https://example.test/cb#access_token=abc&state=x')).toBe(`https://example.test/cb#access_token=${MASK}&state=x`);
    expect(maskUrl('https://example.test/cb#eyJhbGciOiJIUzI1NiJ9abcdef123456')).toBe(`https://example.test/cb#${MASK}`);
    expect(maskUrl('https://example.test/s?postcode=12345&keyword=a&monkey=b&sort=x')).toBe('https://example.test/s?postcode=12345&keyword=a&monkey=b&sort=x');
    for (const k of ['api_key', 'apiKey', 'apikey', 'accessToken', 'X-Auth', 'client_secret', 'sig', 'accesstoken', 'clientsecret', 'userpassword', 'passphrase', 'jsessionid', 'tokens', 'keys', 'api%5Fkey', 'authcode'])
      expect(maskUrl(`https://example.test/s?${k}=v`)).toBe(`https://example.test/s?${k}=${MASK}`);
  });
});
