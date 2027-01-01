import { relative } from 'node:path';
import type { TestCase, TestResult } from '@playwright/test/reporter';
import { KIT_ERROR_CODES, type KitErrorCode } from '../redact.ts';

export interface CaseResult {
  file: string;
  title: string[];
  status: 'passed' | 'failed' | 'skipped' | 'flaky';
  durationMs: number;
  code: KitErrorCode | 'error' | null;
}

const esc = (s: string): string =>
  s.replace(/[^\x09\x0A\x0D\x20-퟿-�]/g, '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

export function renderJunit(cases: CaseResult[], suiteName: string): string {
  const failed = cases.filter((c) => c.status === 'failed').length;
  const skipped = cases.filter((c) => c.status === 'skipped').length;
  const total = cases.reduce((n, c) => n + c.durationMs, 0) / 1000;
  const body = cases
    .map((c) => {
      const name = esc(c.title.join(' > '));
      const open = `    <testcase classname="${esc(c.file)}" name="${name}" time="${(c.durationMs / 1000).toFixed(3)}"`;
      if (c.status === 'failed') return `${open}>\n      <failure message="${esc(c.code ?? 'error')}"/>\n    </testcase>`;
      if (c.status === 'skipped') return `${open}>\n      <skipped/>\n    </testcase>`;
      return `${open}/>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="${esc(suiteName)}" tests="${cases.length}" failures="${failed}" skipped="${skipped}" time="${total.toFixed(3)}">\n${body}\n  </testsuite>\n</testsuites>\n`;
}

export interface SummaryJson {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  byFile: Record<string, { passed: number; failed: number }>;
  failedTitles: string[];
}

export function renderSummary(cases: CaseResult[]): { md: string; json: SummaryJson } {
  const json: SummaryJson = { total: cases.length, passed: 0, failed: 0, skipped: 0, flaky: 0, byFile: {}, failedTitles: [] };
  for (const c of cases) {
    json[c.status]++;
    const f = (json.byFile[c.file] ??= { passed: 0, failed: 0 });
    if (c.status === 'failed') {
      f.failed++;
      json.failedTitles.push(`${c.title.join(' > ')}${c.code ? ` [${c.code}]` : ''}`);
    } else if (c.status !== 'skipped') f.passed++;
  }
  const lines = [
    '## Test run',
    '',
    `total ${json.total} · passed ${json.passed} · failed ${json.failed} · flaky ${json.flaky} · skipped ${json.skipped}`,
    '',
    '| file | passed | failed |',
    '| --- | --- | --- |',
    ...Object.entries(json.byFile).map(([f, n]) => `| ${f} | ${n.passed} | ${n.failed} |`),
  ];
  if (json.failedTitles.length) lines.push('', '### Failed', '', ...json.failedTitles.map((t) => `- ${t}`));
  return { md: `${lines.join('\n')}\n`, json };
}

/** Reads only the status, titles, duration and the error CODE. Never the message body, stdout, attachments or `cause`. */
export function toCaseResult(test: TestCase, result: TestResult): CaseResult {
  const outcome = test.outcome();
  const status: CaseResult['status'] =
    outcome === 'flaky' ? 'flaky' : outcome === 'skipped' ? 'skipped' : result.status === 'passed' || outcome === 'expected' ? 'passed' : 'failed';
  let code: CaseResult['code'] = null;
  if (status === 'failed') {
    // Playwright serialises the error, so the class is gone: the code is the message's first word (see KitAssertionError).
    const first = /^(?:\x1b\[[0-9;]*m|Error: |KitAssertionError: |KitHttpError: )*([a-z_]+)/.exec(result.error?.message ?? '')?.[1];
    code = (KIT_ERROR_CODES as readonly string[]).includes(first ?? '') ? (first as KitErrorCode) : 'error';
  }
  return { file: relative(process.cwd(), test.location.file).replace(/\\/g, '/'), title: test.titlePath().slice(3), status, durationMs: result.duration, code };
}
