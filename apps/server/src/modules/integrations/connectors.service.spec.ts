import { assertAuthConfig, clientIdSecretName } from './connectors.service';

describe('[integrations] connector auth config', () => {
  const ok = { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'cid', scope: 'read write' };

  test('oauth2_client_credentials accepts a token URL, a client id and an optional scope', () => {
    expect(() => assertAuthConfig('oauth2_client_credentials', ok)).not.toThrow();
    expect(() => assertAuthConfig('oauth2_client_credentials', { tokenUrl: ok.tokenUrl, clientId: 'cid' })).not.toThrow();
  });

  test.each([
    ['no client id', { tokenUrl: ok.tokenUrl }],
    ['a blank client id', { tokenUrl: ok.tokenUrl, clientId: '  ' }],
    ['no token URL', { clientId: 'cid' }],
    ['a non-http token URL', { tokenUrl: 'ftp://auth.example.com/t', clientId: 'cid' }],
    ['credentials in the token URL', { tokenUrl: 'https://user:pw@auth.example.com/t', clientId: 'cid' }],
    ['a token URL with whitespace', { tokenUrl: 'https://auth.example.com/ t', clientId: 'cid' }],
    ['a non-text scope', { ...ok, scope: ['read'] }],
  ])('oauth2_client_credentials refuses %s with 422 validation_failed', (_name, cfg) => {
    expect(() => assertAuthConfig('oauth2_client_credentials', cfg)).toThrow(expect.objectContaining({ code: 'validation_failed' }));
  });

  test('oauth2_client_credentials accepts a client id that links to a named secret', () => {
    expect(() => assertAuthConfig('oauth2_client_credentials', { ...ok, clientId: { secret: 'PAY_CLIENT_ID' } })).not.toThrow();
  });

  test.each([
    ['a link with another key beside it', { secret: 'PAY_CLIENT_ID', extra: 1 }],
    ['a link whose name is not a secret name', { secret: 'pay-client-id' }],
    ['a link whose name is not text', { secret: 7 }],
    ['an empty link', {}],
    ['a list', ['PAY_CLIENT_ID']],
    ['a number', 12],
  ])('oauth2_client_credentials refuses a client id that is %s', (_name, clientId) => {
    expect(() => assertAuthConfig('oauth2_client_credentials', { ...ok, clientId })).toThrow(expect.objectContaining({ code: 'validation_failed' }));
  });

  test('clientIdSecretName reads only a strict link', () => {
    expect(clientIdSecretName({ secret: 'A1' })).toBe('A1');
    expect([clientIdSecretName('A1'), clientIdSecretName(null), clientIdSecretName({ secret: 'A1', x: 1 })]).toEqual([null, null, null]);
  });

  test('other auth types are not checked here', () => {
    expect(() => assertAuthConfig('bearer', {})).not.toThrow();
    expect(() => assertAuthConfig('none', { tokenUrl: 1 })).not.toThrow();
  });
});
