import { mfaRequiredByPolicy } from './mfa-policy';

const pool = (row: { ws: boolean; platform: boolean } | undefined) => ({ query: jest.fn().mockResolvedValue({ rows: row ? [row] : [] }) });

describe('[security] mfaRequiredByPolicy (SP1-01d)', () => {
  test('workspace policy or platform membership (with the platform switch) requires it; nothing else does', async () => {
    expect(await mfaRequiredByPolicy(pool({ ws: true, platform: false }) as never, {}, 'u')).toBe(true);
    expect(await mfaRequiredByPolicy(pool({ ws: false, platform: true }) as never, { platformRequireAal2: true }, 'u')).toBe(true);
    expect(await mfaRequiredByPolicy(pool({ ws: false, platform: false }) as never, {}, 'u')).toBe(false);
    expect(await mfaRequiredByPolicy(pool(undefined) as never, {}, 'u')).toBe(false);
  });
  test('the platform switch is passed to the query, so a platform member is not covered while it is off', async () => {
    const p = pool({ ws: false, platform: false });
    await mfaRequiredByPolicy(p as never, {}, 'u');
    await mfaRequiredByPolicy(p as never, { platformRequireAal2: true }, 'u');
    expect(p.query.mock.calls.map((c) => c[1])).toEqual([['u', false], ['u', true]]);
  });
});
