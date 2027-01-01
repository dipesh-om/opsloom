import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { routeFor, warmTargets } from './warm.ts';

describe('[testing] e2e route warm-up', () => {
  test('routeFor fills the workspace slug and dummy ids, and skips catch-alls', () => {
    assert.equal(routeFor('w/[ws]/workflows/[wf]/page.tsx', 'core'), '/w/core/workflows/warm');
    assert.equal(routeFor('(shell)/w/[ws]/settings/page.tsx', 'core'), '/w/core/settings');
    assert.equal(routeFor('page.tsx', 'core'), '/');
    assert.equal(routeFor('w/[ws]/[...path]/page.tsx', 'core'), null);
    assert.equal(routeFor('w/[ws]/layout.tsx', 'core'), null);
  });

  test('warmTargets lists the pages of the builder AND the ops app (report builder tests open ops routes)', () => {
    const t = warmTargets(process.cwd(), 'core');
    assert.deepEqual(t.map((x) => x.app), ['builder', 'ops']);
    assert.ok(t[0].routes.includes('/w/core/modules'));
    assert.ok(t[1].routes.some((r) => /^\/core\/reports\/warm$/.test(r)), t[1].routes.join(' '));
  });
});
