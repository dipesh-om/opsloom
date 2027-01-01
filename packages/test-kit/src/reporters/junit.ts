import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { outDirOf } from '../settings.ts';
import { renderJunit, toCaseResult, type CaseResult } from './render.ts';

/** JUnit with a failure code and no message body, system-out or attachments. */
export default class KitJunitReporter implements Reporter {
  private cases: CaseResult[] = [];
  private opts: { outputFile?: string };
  constructor(opts: { outputFile?: string } = {}) {
    this.opts = opts;
  }
  onTestEnd(test: TestCase, result: TestResult): void {
    // retries: the last result of a test wins
    const c = toCaseResult(test, result);
    const i = this.cases.findIndex((x) => x.file === c.file && x.title.join('\0') === c.title.join('\0'));
    if (i >= 0) this.cases[i] = c;
    else this.cases.push(c);
  }
  onEnd(_result: FullResult): void {
    const file = this.opts.outputFile ?? join(outDirOf(), 'junit.xml');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, renderJunit(this.cases, 'workspace tests'));
  }
  printsToStdio(): boolean {
    return false;
  }
}
