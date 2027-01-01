// The pure decision of `requires()` (requires.ts wraps it in Playwright's test.skip): whether an area is deployed.
import { PlatformHttpError } from '@wb/core/platform/client';

export class AreaNotDeployed extends Error {}

/** True when the probe succeeds, false when it answers 404; any other error propagates. */
export async function probeAvailable(probe: () => Promise<unknown>): Promise<boolean> {
  try {
    await probe();
    return true;
  } catch (err) {
    if (err instanceof PlatformHttpError && err.status === 404) return false;
    throw err;
  }
}

/** `WB_E2E_FORBID_SKIP=1` (or `true`): a 404 probe must fail the test instead of skipping it. */
export function forbidSkip(env: Record<string, string | undefined> = process.env): boolean {
  return env.WB_E2E_FORBID_SKIP === '1' || env.WB_E2E_FORBID_SKIP === 'true';
}

/** What `requires()` does with the probe result: nothing when deployed; the skip reason when not; or it throws under FORBID_SKIP. */
export function gate(available: boolean, message: string, env: Record<string, string | undefined> = process.env): { skip: string | null } {
  if (available) return { skip: null };
  if (forbidSkip(env)) throw new AreaNotDeployed(`${message} (WB_E2E_FORBID_SKIP is set, so this is a failure, not a skip)`);
  return { skip: message };
}
