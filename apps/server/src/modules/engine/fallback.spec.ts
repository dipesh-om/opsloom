// LIM-UNPUBLISH-T4: which version an unpublish falls back to (spec §5.1) and the open-run state gate (§5.3). Pure functions. Fictional data only.
import { missingStateKeys, pickFallback, type FallbackCandidate } from './fallback';

const v = (version: number, status: string, published = true): FallbackCandidate => ({ id: `v${version}`, version, status, publishedAt: published ? '2026-10-01T00:00:00Z' : null });

describe('[engine] unpublish fallback selection', () => {
  test('pickFallback: highest archived below the retired one; skips retired, draft and never-published; null when none', () => {
    expect(pickFallback([v(1, 'archived'), v(2, 'archived'), v(3, 'published')], 3)).toEqual({ id: 'v2', version: 2 });
    // a retired version in between is never a candidate
    expect(pickFallback([v(1, 'archived'), v(2, 'retired'), v(3, 'published')], 3)).toEqual({ id: 'v1', version: 1 });
    // a draft and a never-published archived row are skipped
    expect(pickFallback([v(1, 'archived'), v(2, 'archived', false), v(3, 'published'), v(4, 'draft', false)], 3)).toEqual({ id: 'v1', version: 1 });
    // only versions BELOW the retired one count, even when a higher archived one exists
    expect(pickFallback([v(1, 'archived'), v(2, 'published'), v(3, 'archived')], 2)).toEqual({ id: 'v1', version: 1 });
    expect(pickFallback([v(1, 'retired'), v(2, 'published')], 2)).toBeNull();
    expect(pickFallback([v(1, 'published')], 1)).toBeNull();
    expect(pickFallback([], 5)).toBeNull();
    // input order does not matter
    expect(pickFallback([v(3, 'published'), v(1, 'archived'), v(2, 'archived')], 3)).toEqual({ id: 'v2', version: 2 });
  });

  test('missingStateKeys: the keys open runs can reach that the fallback lacks, sorted, once each', () => {
    expect(missingStateKeys([['start', 'review', 'done'], ['start', 'done', 'hold']], ['start', 'done'])).toEqual(['hold', 'review']);
    expect(missingStateKeys([['start', 'done']], ['done', 'start', 'extra'])).toEqual([]);
    expect(missingStateKeys([], ['start'])).toEqual([]);
  });
});
