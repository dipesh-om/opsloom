// Fails an e2e run that has stopped making progress, and names the test it stopped in.
// A test that outruns its 60 s timeout fails on its own; what is left is a hang outside a test (a fixture hook, a worker that never reports, a stuck teardown).
// Without this, the run sits there until the CI job timeout cancels it with no hint where, holding a labelled runner for the whole time.
// The clock restarts on every test start and every test end, so a slow but moving shard (about 16 s a test under load) is never touched.

export type Timers = {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
};

const REAL: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as NodeJS.Timeout) };

/** 5 min: five times the per-test timeout, far above the slowest legitimate gap between two events (a 44 s test plus its hooks). */
export const DEFAULT_STALL_MS = 300_000;

export function stallMsFromEnv(env: NodeJS.ProcessEnv): number {
  const n = Number(env.E2E_STALL_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STALL_MS;
}

/** Slack added to a running test's own timeout before silence counts as a stall. */
export const TEST_GRACE_MS = 60_000;

/**
 * 20 min: the limit once every test has run. What is left is the global teardown (removeRunFixtures archives and purges every fixture the run
 * made), which reports nothing to the reporter; after a full T2 run (1,242 tests) on a loaded runner it took over 5 min, and the 5 min limit
 * failed a run whose tests had all finished (nightly 48500613509).
 */
export const DEFAULT_TEARDOWN_MS = 1_200_000;

export function teardownMsFromEnv(env: NodeJS.ProcessEnv): number {
  const n = Number(env.E2E_TEARDOWN_STALL_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TEARDOWN_MS;
}

export class StallWatchdog {
  private handle: unknown = null;
  private running: string | null = null;
  private limitMs = 0;
  private runLimit = 0;
  /** The limit while no test runs: the base one between tests, the teardown one after the last test. */
  private idleLimit: number;
  private lastEvent = 'before the first test';

  private readonly stallMs: number;
  private readonly onStall: (message: string) => void;
  private readonly timers: Timers;

  constructor(stallMs: number, onStall: (message: string) => void, timers: Timers = REAL) {
    this.stallMs = stallMs;
    this.idleLimit = stallMs;
    this.onStall = onStall;
    this.timers = timers;
  }

  /** `timeoutMs` is the test's own timeout: while it runs the limit is at least that plus a minute, so a test that declares its timeout up front is not cut short (one that calls test.setTimeout() in its body is only protected by progress()). */
  testStarted(title: string, timeoutMs?: number): void {
    this.running = title;
    this.lastEvent = `start of ${title}`;
    this.runLimit = timeoutMs === undefined ? this.stallMs : Math.max(this.stallMs, timeoutMs + TEST_GRACE_MS);
    this.arm(this.runLimit);
  }

  /** Any Playwright step or console line from the test: proof the run is alive. Restarts the clock with the limit the running test already has (the base one between tests).
   * A test that calls test.setTimeout() in its body is still seen with the default timeout when it starts, so steps and output, not the declared timeout, are what keep a long test alive. */
  progress(): void {
    this.arm(this.running === null ? this.idleLimit : this.runLimit);
  }

  testEnded(title: string): void {
    this.running = null;
    this.lastEvent = `end of ${title}`;
    this.arm();
  }

  /** Every test has run: the global teardown is next, with its own limit (`teardownMs`), and a stall names it. */
  allTestsEnded(teardownMs: number = DEFAULT_TEARDOWN_MS): void {
    this.running = null;
    this.lastEvent = 'last test (in the global teardown)';
    this.idleLimit = teardownMs;
    this.arm(teardownMs);
  }

  /** Starts the clock at the run start too, so a hang in setup of the first test is caught. */
  runStarted(): void {
    this.arm();
  }

  stop(): void {
    if (this.handle !== null) this.timers.clear(this.handle);
    this.handle = null;
  }

  private arm(ms: number = this.stallMs): void {
    this.stop();
    this.limitMs = ms;
    this.handle = this.timers.set(() => this.fire(), ms);
  }

  private fire(): void {
    const where = this.running ? `while running: ${this.running}` : `after the ${this.lastEvent}, no test running`;
    this.onStall(`E2E STALL: no test started or finished for ${Math.round(this.limitMs / 1000)} s ${where}`);
  }
}
