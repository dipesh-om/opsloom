import type { Change } from '@wb/config-format';
import { changesHash, sanitizeChange } from './changes';
import { BUILT_IN_CHECKS, newerVersion, platformTooOld } from './checks';

describe('[platform] platform version compare', () => {
  it.each([
    ['1.0.0', '1.0.0', false],
    ['1.2.0', '1.1.9', false],
    ['1.0.0', '1.0.1', true],
    ['1.9.9', '2.0.0', true],
    ['10.0.0', '9.0.0', false],
  ])('server %s, package needs %s: too old = %s', (have, want, old) => {
    expect(platformTooOld(have, want)).toBe(old);
  });

  it('an unparsable version is never satisfied', () => {
    expect(platformTooOld('1.0.0', 'latest')).toBe(true);
    expect(platformTooOld('1.0.0', '')).toBe(true);
    expect(platformTooOld('1.0.0', '1.0')).toBe(true);
    expect(platformTooOld('x', '1.0.0')).toBe(true);
  });

  it('newerVersion picks the newer, and the unparsable one wins', () => {
    expect(newerVersion('1.0.0', '1.2.0')).toBe('1.2.0');
    expect(newerVersion('2.0.0', '1.2.0')).toBe('2.0.0');
    expect(newerVersion('1.0.0', 'nope')).toBe('nope');
  });
});

describe('[platform] plan changes', () => {
  const change: Change = {
    op: 'change',
    id: 'table:cars',
    kind: 'table',
    key: 'cars',
    fields: [{ path: 'label', before: 'CANARY-BEFORE', after: 'CANARY-AFTER' }],
    rows: { added: ['a #1'], changed: ['b #2'], removed: [] },
  };

  it('a reported change holds paths and row keys, never a before or after', () => {
    const s = sanitizeChange(change);
    expect(s.fields).toEqual(['label']);
    expect(s.rows).toEqual({ added: ['a #1'], changed: ['b #2'], removed: [] });
    expect(JSON.stringify(s)).not.toMatch(/CANARY/);
  });

  it('the changes hash moves with a field value and is stable otherwise', () => {
    const other: Change = { ...change, fields: [{ path: 'label', before: 'CANARY-BEFORE', after: 'CANARY-OTHER' }] };
    expect(changesHash([change])).toBe(changesHash([structuredClone(change)]));
    expect(changesHash([change])).not.toBe(changesHash([other]));
  });
});

describe('[platform] built-in plan checks', () => {
  it('runs the provisional check', () => {
    expect(BUILT_IN_CHECKS.map((c) => c.name)).toContain('provisional');
  });
  it('runs the state-lock read check (a hidden state lock under a check or transform)', () => {
    expect(BUILT_IN_CHECKS.map((c) => c.name)).toContain('state_lock_reads');
  });
});
