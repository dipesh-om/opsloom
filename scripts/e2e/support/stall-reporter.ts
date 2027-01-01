import path from 'node:path';
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult, TestStep } from '@playwright/test/reporter';
import { StallWatchdog, stallMsFromEnv, teardownMsFromEnv } from './stall-watchdog.ts';

// Note: process.exit does not kill a worker blocked in Atomics.wait; the runner reaps leftovers at job end.
// Reporter wrapper around StallWatchdog: on a stall it prints the running test and ends the run with exit code 1 (the workers go with the parent).
// E2E_STALL_MS overrides the 5 min default (the tests of this file use a few hundred ms); once every test has run, the global teardown gets
// E2E_TEARDOWN_STALL_MS (default 20 min) instead.
export default class StallReporter implements Reporter {
  private total = 0;
  private readonly done = new Set<string>();

  private readonly dog = new StallWatchdog(stallMsFromEnv(process.env), (msg) => {
    process.stderr.write(`\n${msg}\n`);
    process.exit(1);
  });

  printsToStdio(): boolean {
    return false;
  }

  onBegin(_config: FullConfig, suite: Suite): void {
    this.total = suite.allTests().length;
    this.dog.runStarted();
  }

  onTestBegin(test: TestCase): void {
    this.dog.testStarted(label(test), test.timeout);
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    this.dog.testEnded(label(test));
    // a test is done when it will not be retried: it passed (or failed as expected), was skipped, or used its last retry
    if (result.status === test.expectedStatus || result.status === 'skipped' || result.retry >= test.retries) this.done.add(test.id);
    if (this.total > 0 && this.done.size >= this.total) this.dog.allTestsEnded(teardownMsFromEnv(process.env));
  }

  onStepBegin(_test: TestCase, _result: TestResult, _step: TestStep): void {
    this.dog.progress();
  }

  onStepEnd(_test: TestCase, _result: TestResult, _step: TestStep): void {
    this.dog.progress();
  }

  onStdOut(): void {
    this.dog.progress();
  }

  onStdErr(): void {
    this.dog.progress();
  }

  onEnd(_result: FullResult): void {
    this.dog.stop();
  }
}

function label(t: TestCase): string {
  const file = path.relative(process.cwd(), t.location.file);
  return `${file}:${t.location.line} ${t.titlePath().slice(3).join(' › ')}`;
}
