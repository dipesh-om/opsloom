import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PlatformHttpError } from '@wb/core/platform/client';
import { AreaNotDeployed, forbidSkip, gate, probeAvailable } from './probe.ts';

const MSG = 'engine endpoints (Track D) are not deployed: /v1/workspaces/core/workflows answers 404';

describe('[ops-ui] e2e requires() gate', () => {
  test('a successful probe means deployed', async () => {
    assert.equal(await probeAvailable(async () => ({ ok: true })), true);
  });

  test('a 404 means not deployed; any other error throws', async () => {
    assert.equal(await probeAvailable(async () => { throw new PlatformHttpError(404, 'not_found', 'nope'); }), false);
    await assert.rejects(probeAvailable(async () => { throw new PlatformHttpError(500, 'internal', 'down'); }), /down/);
    await assert.rejects(probeAvailable(async () => { throw new PlatformHttpError(403, 'forbidden', 'no'); }), /no/);
    await assert.rejects(probeAvailable(async () => { throw new TypeError('fetch failed'); }), /fetch failed/);
  });

  test('not deployed skips with the area, track and path message', () => {
    assert.deepEqual(gate(false, MSG, {}), { skip: MSG });
    assert.deepEqual(gate(true, MSG, {}), { skip: null });
  });

  test('WB_E2E_FORBID_SKIP turns the skip into a failure with the same message', () => {
    for (const v of ['1', 'true']) assert.throws(() => gate(false, MSG, { WB_E2E_FORBID_SKIP: v }), (e: Error) => e instanceof AreaNotDeployed && e.message.startsWith(MSG));
    assert.deepEqual(gate(true, MSG, { WB_E2E_FORBID_SKIP: '1' }), { skip: null });
    for (const v of [undefined, '', '0', 'no']) assert.equal(forbidSkip({ WB_E2E_FORBID_SKIP: v }), false);
  });
});
