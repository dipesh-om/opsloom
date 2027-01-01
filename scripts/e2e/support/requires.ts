import { test } from '@playwright/test';
import { apiAs, WORKSPACE } from './api.ts';
import { gate, probeAvailable } from './probe.ts';

// Specs that need a track which has not merged yet are written now and gated: they skip (with the reason in the
// report) while the area's probe endpoint answers 404, and must run, with 0 skipped, at checkpoint W2.
// WB_E2E_FORBID_SKIP=1 (or `true`): a 404 probe THROWS (same message) instead of skipping, so a checkpoint run cannot
// pass with gated specs silently skipped. Any other probe error always throws. Pure parts: ./probe.ts.

export type Area = 'engine' | 'forms' | 'collab';

const PROBE: Record<Area, { path: string; track: string }> = {
  engine: { path: `/v1/workspaces/${WORKSPACE.slug}/workflows`, track: 'D' },
  forms: { path: `/v1/workspaces/${WORKSPACE.slug}/forms`, track: 'O' },
  collab: { path: `/v1/workspaces/${WORKSPACE.slug}/notifications`, track: 'P' },
};

const cache = new Map<Area, Promise<boolean>>();

async function available(area: Area): Promise<boolean> {
  const api = await apiAs('alice');
  return probeAvailable(() => api.get(PROBE[area].path));
}

/** Call at the top of a test (or in a `beforeEach`): skips the test when the area's endpoints are not deployed. */
export async function requires(area: Area): Promise<void> {
  let ok = cache.get(area);
  if (!ok) cache.set(area, (ok = available(area)));
  const { skip } = gate(await ok, `${area} endpoints (Track ${PROBE[area].track}) are not deployed: ${PROBE[area].path} answers 404`);
  test.skip(skip !== null, skip ?? '');
}
