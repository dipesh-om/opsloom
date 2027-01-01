import {
  assertPublicHost,
  blockedAddressReason,
  BlockedRequestError,
  checkUrl,
  guardedLookup,
  guardOptionsFromEnv,
  isBlockedAddress,
  parseIPv4Loose,
  parseIPv6,
  type LookupFn,
} from './ssrf';

// Ported from v2 main:packages/core/src/server/integrations/integrations.test.ts ("ssrf:" cases) plus Track N Task 8a.
const deny = { allowPrivate: false };
const allow = { allowPrivate: true };

const fake =
  (addrs: string[]): LookupFn =>
  (_h, _o, cb) =>
    cb(
      null,
      addrs.map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 })),
    );

describe('[security] SSRF guard', () => {
  test('private, loopback, link-local and reserved IPv4 are blocked', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.1.1',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '198.18.0.1',
      '192.0.2.10',
      '198.51.100.7',
      '203.0.113.9',
      '192.0.0.8',
    ]) {
      expect([ip, isBlockedAddress(ip, deny)]).toEqual([ip, true]);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '93.184.216.34']) {
      expect([ip, isBlockedAddress(ip, deny)]).toEqual([ip, false]);
    }
  });

  test('decimal, hex, octal and short IPv4 forms are normalised', () => {
    expect(parseIPv4Loose('2130706433')).toBe(0x7f000001);
    expect(parseIPv4Loose('0x7f000001')).toBe(0x7f000001);
    expect(parseIPv4Loose('0x7f.0.0.1')).toBe(0x7f000001);
    expect(parseIPv4Loose('0177.0.0.1')).toBe(0x7f000001);
    expect(parseIPv4Loose('127.1')).toBe(0x7f000001);
    expect(parseIPv4Loose('10.1.65535')).toBe(0x0a01ffff);
    expect(parseIPv4Loose('127.0.0.1.')).toBe(0x7f000001);
    expect(parseIPv4Loose('256.1.1.1')).toBeNull();
    expect(parseIPv4Loose('1.2.3.4.5')).toBeNull();
    expect(parseIPv4Loose('1..2')).toBeNull();
    expect(parseIPv4Loose('example.com')).toBeNull();
    for (const host of ['2130706433', '0x7f000001', '0177.0.0.1', '127.1', '017700000001']) {
      expect([host, isBlockedAddress(host, deny)]).toEqual([host, true]);
    }
  });

  test('IPv6 loopback, ULA, link-local, IPv4-mapped, NAT64 and 6to4 are blocked', () => {
    expect(parseIPv6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6('[::ffff:127.0.0.1]')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(parseIPv6('fe80::1%eth0')).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6('not-an-ip')).toBeNull();
    for (const ip of [
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '64:ff9b::a9fe:a9fe',
      '2002:7f00:1::',
      '::127.0.0.1',
      '::ffff:0:7f00:1',
      '64:ff9b:1::7f00:1',
      '64:ff9b:1:0808:0008:0800::',
      '2001:db8::1',
      '100::1',
      'fe80::1%eth0',
    ]) {
      expect([ip, isBlockedAddress(ip, deny)]).toEqual([ip, true]);
    }
    for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '2002:0808:0808::']) {
      expect([ip, isBlockedAddress(ip, deny)]).toEqual([ip, false]);
    }
  });

  test('metadata endpoints stay blocked even when private addresses are allowed', () => {
    expect(isBlockedAddress('127.0.0.1', allow)).toBe(false);
    expect(isBlockedAddress('10.0.0.5', allow)).toBe(false);
    expect(isBlockedAddress('::1', allow)).toBe(false);
    for (const ip of [
      '169.254.169.254',
      '169.254.170.2',
      '100.100.100.200',
      'fd00:ec2::254',
      '::ffff:169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      '2002:a9fe:a9fe::',
      '::ffff:0:a9fe:a9fe',
      '64:ff9b:1::a9fe:a9fe',
      '64:ff9b:1:a9fe:00a9:fe00::',
    ]) {
      expect([ip, blockedAddressReason(ip, allow)]).toEqual([ip, expect.stringMatching(/metadata/)]);
    }
    for (const u of [
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/',
      'http://metadata/',
      'http://instance-data/',
      'http://METADATA.google.internal./',
      'http://metadata.google.internal../',
      'http://metadata../',
      'http://0xa9fea9fe/latest/meta-data',
      'http://[fd00:ec2::254]/',
    ]) {
      expect(() => checkUrl(u, allow)).toThrow(BlockedRequestError);
    }
    expect(() => checkUrl('http://0xa9fea9fe/latest/meta-data', allow)).toThrow(/metadata/);
  });

  test('checkUrl: https only, no credentials, localhost/.localhost/.internal blocked unless private is allowed', () => {
    expect(checkUrl('https://api.example.com/x', deny).hostname).toBe('api.example.com');
    expect(() => checkUrl('http://api.example.com', deny)).toThrow(/Only https/);
    expect(() => checkUrl('ftp://example.com', allow)).toThrow(/Only https/);
    expect(() => checkUrl('https://u:p@example.com', deny)).toThrow(/credentials/);
    expect(() => checkUrl('https://u@example.com', deny)).toThrow(/credentials/);
    expect(() => checkUrl('not a url', deny)).toThrow(/Invalid URL/);
    for (const u of [
      'https://127.0.0.1/',
      'https://2130706433/',
      'https://0x7f.1/',
      'https://[::1]/',
      'https://[::ffff:7f00:1]/',
      'https://localhost/',
      'https://a.localhost/',
      'https://10.0.0.1:8443/',
      'https://foo.internal/',
      'https://LOCALHOST./',
      'https://localhost../',
      'https://foo.internal../',
      'https://0/',
      'https://[::]/',
      'https://[::ffff:0:7f00:1]/',
    ]) {
      expect(() => checkUrl(u, deny)).toThrow(BlockedRequestError);
    }
    expect(() => checkUrl('http://127.0.0.1:3004/pincode', allow)).not.toThrow();
    expect(() => checkUrl('http://localhost:3004/pincode', allow)).not.toThrow();
  });

  test('every resolved address is checked (DNS rebinding)', async () => {
    await expect(assertPublicHost('ok.example', deny, fake(['93.184.216.34']))).resolves.toEqual(['93.184.216.34']);
    await expect(assertPublicHost('rebind.example', deny, fake(['93.184.216.34', '127.0.0.1']))).rejects.toThrow(
      BlockedRequestError,
    );
    await expect(assertPublicHost('v6.example', deny, fake(['::1']))).rejects.toThrow(BlockedRequestError);
    await expect(assertPublicHost('empty.example', deny, fake([]))).rejects.toThrow(/No address/);
    await expect(assertPublicHost('dev.example', allow, fake(['127.0.0.1']))).resolves.toEqual(['127.0.0.1']);
    await expect(assertPublicHost('md.example', allow, fake(['169.254.169.254']))).rejects.toThrow(/metadata/);
  });

  test('guardedLookup answers in the single-address form node:net expects', async () => {
    const lookup = guardedLookup(deny, fake(['93.184.216.34', '2606:4700:4700::1111']));
    const single = await new Promise<[unknown, unknown, unknown]>((resolve) =>
      lookup('ok.example', {}, (err, address, family) => resolve([err, address, family])),
    );
    expect(single).toEqual([null, '93.184.216.34', 4]);
    const failing: LookupFn = (_h, _o, cb) => cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), []);
    const err = await new Promise<unknown>((resolve) => guardedLookup(deny, failing)('x.example', {}, (e) => resolve(e)));
    expect(err).toMatchObject({ code: 'ENOTFOUND' });
  });

  test('guardOptionsFromEnv reads INTEGRATIONS_ALLOW_PRIVATE (only "true" allows)', () => {
    expect(guardOptionsFromEnv({ INTEGRATIONS_ALLOW_PRIVATE: 'true' })).toEqual({ allowPrivate: true });
    expect(guardOptionsFromEnv({ INTEGRATIONS_ALLOW_PRIVATE: true })).toEqual({ allowPrivate: true });
    expect(guardOptionsFromEnv({ INTEGRATIONS_ALLOW_PRIVATE: 'false' })).toEqual({ allowPrivate: false });
    expect(guardOptionsFromEnv({ INTEGRATIONS_ALLOW_PRIVATE: '1' })).toEqual({ allowPrivate: false });
    expect(guardOptionsFromEnv({})).toEqual({ allowPrivate: false });
  });
});
