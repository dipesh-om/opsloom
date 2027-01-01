// Fixture module keys carry their creation time and the run that made them, so cleanup can tell "mine" from "someone
// else's still running" in the shared e2e workspace: `e2e_<epochSec>_<runId>_<rand>`. Pure, no I/O.

/** Fixtures older than this belong to a crashed or forgotten run and may be removed by anyone. */
export const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

const KEY_RE = /^e2e_(\d{9,11})_([0-9a-f]{8})_([0-9a-f]{6})$/;

export function fixtureModuleKey(runId: string, rand: string, now: number = Date.now()): string {
  return `e2e_${Math.floor(now / 1000)}_${runId}_${rand}`;
}

export function parseFixtureKey(key: string): { epochSec: number; runId: string } | null {
  const m = KEY_RE.exec(key);
  return m ? { epochSec: Number(m[1]), runId: m[2]! } : null;
}

/** Only keys in the current format can be aged; anything else (an older format, a hand-made module) is left alone. */
export function isStaleFixtureKey(key: string, now: number = Date.now(), maxAgeMs: number = STALE_AFTER_MS): boolean {
  const parsed = parseFixtureKey(key);
  return !!parsed && now - parsed.epochSec * 1000 > maxAgeMs;
}

export function isRunFixtureKey(key: string, runId: string): boolean {
  return parseFixtureKey(key)?.runId === runId;
}
