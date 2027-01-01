import { mockFor, writeHostAllowed } from './env-safety';

describe('[platform] environment safety: allowed write hosts (Task 29, pure part)', () => {
  it('no allow-list (null) allows every operation', () => {
    expect(writeHostAllowed(null, 'api.partner.example', false)).toBe(true);
    expect(writeHostAllowed(undefined, 'api.partner.example', false)).toBe(true);
  });

  it('a read-only operation is allowed whatever the list says, even an empty one', () => {
    expect(writeHostAllowed([], 'api.partner.example', true)).toBe(true);
    expect(writeHostAllowed(['sandbox.partner.example'], 'api.partner.example', true)).toBe(true);
  });

  it('a write to a listed host is allowed, to any other host refused (host_not_allowed)', () => {
    const list = ['sandbox.partner.example'];
    expect(writeHostAllowed(list, 'sandbox.partner.example', false)).toBe(true);
    expect(writeHostAllowed(list, 'api.partner.example', false)).toBe(false);
    expect(writeHostAllowed(list, 'sandbox.partner.example.evil.test', false)).toBe(false);
    expect(writeHostAllowed(list, 'evilsandbox.partner.example', false)).toBe(false);
  });

  it('an empty list refuses every write (fail closed)', () => {
    expect(writeHostAllowed([], 'sandbox.partner.example', false)).toBe(false);
  });

  it('matching ignores case, a trailing dot, a port and spaces around the entry; a missing or empty host is refused', () => {
    expect(writeHostAllowed([' Sandbox.Partner.Example '], 'SANDBOX.partner.example.', false)).toBe(true);
    expect(writeHostAllowed(['sandbox.partner.example'], 'sandbox.partner.example:8443', false)).toBe(true);
    expect(writeHostAllowed(['sandbox.partner.example'], '', false)).toBe(false);
    expect(writeHostAllowed(['sandbox.partner.example'], null, false)).toBe(false);
    expect(writeHostAllowed(['sandbox.partner.example'], undefined, false)).toBe(false);
  });

  it('a "*." entry matches subdomains only, never the bare domain or a look-alike', () => {
    const list = ['*.sandbox.example'];
    expect(writeHostAllowed(list, 'a.sandbox.example', false)).toBe(true);
    expect(writeHostAllowed(list, 'a.b.sandbox.example', false)).toBe(true);
    expect(writeHostAllowed(list, 'sandbox.example', false)).toBe(false);
    expect(writeHostAllowed(list, 'xsandbox.example', false)).toBe(false);
    expect(writeHostAllowed(['*'], 'anything.example', false)).toBe(false); // a bare wildcard is not a host pattern
    expect(writeHostAllowed(['*.'], 'anything.example', false)).toBe(false);
  });
});

describe('[platform] environment safety: mocks (Task 29, pure part)', () => {
  const mocks = { 'crm.create_contact': { id: 'c_1' }, 'crm.empty': null };

  it('returns the canned response for a connector.op key outside production', () => {
    for (const env of ['dev', 'qa', 'staging']) expect(mockFor(mocks, 'crm.create_contact', { environment: env, configMode: 'locked' })).toEqual({ mocked: true, response: { id: 'c_1' } });
  });

  it('a mock whose canned response is null still counts as a mock', () => {
    expect(mockFor(mocks, 'crm.empty', { environment: 'qa', configMode: 'locked' })).toEqual({ mocked: true, response: null });
  });

  it('mocks are ignored in production (prod, production, any case), also when the workspace is not in open mode', () => {
    for (const env of ['prod', 'production', 'PROD', 'Production']) expect(mockFor(mocks, 'crm.create_contact', { environment: env, configMode: 'locked' })).toEqual({ mocked: false });
  });

  it('open config mode honours mocks even on a production-named environment', () => {
    expect(mockFor(mocks, 'crm.create_contact', { environment: 'prod', configMode: 'open' })).toEqual({ mocked: true, response: { id: 'c_1' } });
  });

  it('an unknown environment name (missing or empty) is treated as production: no mock', () => {
    expect(mockFor(mocks, 'crm.create_contact', { environment: undefined, configMode: 'locked' })).toEqual({ mocked: false });
    expect(mockFor(mocks, 'crm.create_contact', { environment: '', configMode: 'locked' })).toEqual({ mocked: false });
  });

  it('no mocks (null), an unlisted operation or inherited object keys give no mock', () => {
    expect(mockFor(null, 'crm.create_contact', { environment: 'qa', configMode: 'locked' })).toEqual({ mocked: false });
    expect(mockFor(mocks, 'crm.other', { environment: 'qa', configMode: 'locked' })).toEqual({ mocked: false });
    expect(mockFor(mocks, 'constructor', { environment: 'qa', configMode: 'locked' })).toEqual({ mocked: false });
    expect(mockFor(mocks, '__proto__', { environment: 'qa', configMode: 'locked' })).toEqual({ mocked: false });
  });

  it('the canned response is returned as a copy, so a caller cannot change the stored mock', () => {
    const r = mockFor(mocks, 'crm.create_contact', { environment: 'qa', configMode: 'locked' });
    (r as { response: { id: string } }).response.id = 'changed';
    expect(mocks['crm.create_contact']).toEqual({ id: 'c_1' });
  });
});
