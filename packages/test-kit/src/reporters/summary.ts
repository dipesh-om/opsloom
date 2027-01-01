import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { outDirOf } from '../settings.ts';
import { renderSummary, toCaseResult, type CaseResult } from './render.ts';

/** Counts-only summary (summary.md and summary.json) and one `ok|FAIL <title>` line per test. */
export default class KitSummaryReporter implements Reporter {
  private cases: CaseResult[] = [];
  private opts: { outputFile?: string };
  constructor(opts: { outputFile?: string } = {}) {
    this.opts = opts;
  }
  onTestEnd(test: TestCase, result: TestResult): void {
    const c = toCaseResult(test, result);
    const i = this.cases.findIndex((x) => x.file === c.file && x.title.join('\0') === c.title.join('\0'));
    if (i >= 0) this.cases[i] = c;
    else this.cases.push(c);
    if (result.status === 'passed' || result.retry === test.retries || result.status === 'skipped') {
      process.stdout.write(`${c.status === 'failed' ? 'FAIL' : 'ok'} ${c.title.join(' > ')}${c.code ? ` [${c.code}]` : ''}\n`);
    }
  }
  onEnd(_result: FullResult): void {
    const md = this.opts.outputFile ?? join(outDirOf(), 'summary.md');
    const { md: text, json } = renderSummary(this.cases);
    mkdirSync(dirname(md), { recursive: true });
    writeFileSync(md, text);
    writeFileSync(md.replace(/\.md$/, '') + '.json', JSON.stringify(json, null, 2));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  }
  /** A setup or worker failure: one fixed line, nothing from the error. */
  onError(): void {
    process.stdout.write('ERROR setup or worker failed [error]\n');
  }
  printsToStdio(): boolean {
    return true;
  }
}
