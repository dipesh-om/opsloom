import { applyAuth, toStaticAuth } from './apply-auth';

function run(kind: Parameters<typeof applyAuth>[0], cfg: Parameters<typeof applyAuth>[1], secret = 's3cret') {
  const url = new URL('https://api.test/v1');
  const headers: Record<string, string> = {};
  const { secretParam } = applyAuth(kind, cfg, secret, url, (n, v) => {
    headers[n] = v;
  });
  return { url: url.toString(), headers, secretParam };
}

describe('[integrations] applyAuth', () => {
  it('api_key_header uses the configured header, else X-API-Key', () => {
    expect(run('api_key_header', { header: 'X-Token' }).headers).toEqual({ 'X-Token': 's3cret' });
    expect(run('api_key_header', {}).headers).toEqual({ 'X-API-Key': 's3cret' });
  });
  it('api_key_query uses the configured parameter, else api_key, and reports it', () => {
    expect(run('api_key_query', { param: 'k' })).toMatchObject({ url: 'https://api.test/v1?k=s3cret', secretParam: 'k' });
    expect(run('api_key_query', {})).toMatchObject({ url: 'https://api.test/v1?api_key=s3cret', secretParam: 'api_key' });
  });
  it('bearer and basic set Authorization', () => {
    expect(run('bearer', {}).headers).toEqual({ Authorization: 'Bearer s3cret' });
    expect(run('basic', { username: 'u' }).headers).toEqual({ Authorization: `Basic ${Buffer.from('u:s3cret').toString('base64')}` });
    expect(run('basic', {}).headers.Authorization).toBe(`Basic ${Buffer.from(':s3cret').toString('base64')}`);
  });
});

describe('[inflow] toStaticAuth (inflow stored shape)', () => {
  it('maps api_key to header or query by queryParam', () => {
    expect(toStaticAuth({ auth: 'api_key', header: 'X-K' })).toEqual({ kind: 'api_key_header', cfg: { header: 'X-K' } });
    expect(toStaticAuth({ auth: 'api_key', queryParam: 'key', header: 'X-K' })).toEqual({ kind: 'api_key_query', cfg: { param: 'key' } });
    expect(toStaticAuth({ auth: 'api_key', queryParam: '' })).toMatchObject({ kind: 'api_key_header' });
  });
  it('passes bearer/basic and ignores kinds without a static secret', () => {
    expect(toStaticAuth({ auth: 'basic', username: 'u' })).toEqual({ kind: 'basic', cfg: { username: 'u' } });
    expect(toStaticAuth({ auth: 'bearer' })?.kind).toBe('bearer');
    expect(toStaticAuth({ auth: 'oauth2_client_credentials' })).toBeNull();
    expect(toStaticAuth({})).toBeNull();
  });
});
