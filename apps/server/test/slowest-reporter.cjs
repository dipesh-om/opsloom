'use strict';
// Diagnostic only: prints the per-suite time and the slowest tests at the end of a jest run, so the CI log shows where
// the time goes. It never sets an exit code and never prints anything but names and seconds.
const TOP_TESTS = 30;
const TOP_SUITES = 15;

class SlowestReporter {
  getLastError() {
    return undefined;
  }

  onRunComplete(_contexts, results) {
    try {
      const root = process.cwd();
      const suites = (results?.testResults ?? []).map((s) => ({ name: s.testFilePath.replace(root, '.'), ms: s.perfStats.end - s.perfStats.start, tests: s.testResults.length }));
      const tests = (results?.testResults ?? []).flatMap((s) =>
        s.testResults.map((t) => ({ name: `${s.testFilePath.split('/').pop()} › ${t.fullName}`, ms: t.duration ?? 0 })),
      );
      const line = (x) => `${(x.ms / 1000).toFixed(1).padStart(8)} s  ${x.name.slice(0, 200)}`;
      const out = ['', `slowest suites (top ${TOP_SUITES} of ${suites.length}):`];
      out.push(...suites.sort((a, b) => b.ms - a.ms).slice(0, TOP_SUITES).map((x) => `${line(x)}  (${x.tests} tests)`));
      out.push(`slowest tests (top ${TOP_TESTS} of ${tests.length}):`);
      out.push(...tests.sort((a, b) => b.ms - a.ms).slice(0, TOP_TESTS).map(line));
      process.stderr.write(`${out.join('\n')}\n`);
    } catch (e) {
      process.stderr.write(`slowest-reporter: skipped (${e && e.message})\n`);
    }
  }
}

module.exports = SlowestReporter;
