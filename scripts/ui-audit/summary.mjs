// What the page audit prints in the job log when it fails (the junit/artifact upload may be unavailable, so the log has to say it):
// the audit's totals, a capped list, and, when the crawl itself stops, where it stopped. Pure functions: no I/O, so they are unit tested.

export const LOG_CAP = 60;

/** `text` cut to `max` lines; when something was cut, a last line says how many lines the log leaves out (the job summary has all of them). */
export function capLines(text, max = LOG_CAP) {
  const lines = String(text).split('\n');
  if (lines.length <= max) return String(text);
  return [...lines.slice(0, max - 1), `... ${lines.length - (max - 1)} more lines (the whole report is in the job summary and out/report.md)`].join('\n');
}

/** One line: pages audited, new problems, snapshots missing, pages retried after a 5xx/429. @param {{pages: number, newProblems: number, missing: number, retries?: number}} t */
export function totalsLine({ pages, newProblems, missing, retries = 0 }) {
  return `page audit totals: ${pages} pages audited, ${newProblems} new problems, ${missing} snapshots missing, ${retries} retried after a 5xx or 429`;
}

/**
 * The crawl stopped before it saved a result (a page that did not load, a sign-in that failed): the last page it was on and how many
 * snapshots it took before that. `progress` is out/progress.json as audit.spec.ts writes it; a missing or unreadable file says so.
 * @param {{retries?: number, apps?: Record<string, {snapshots: number, last: {page: string, viewport: string} | null}>} | null} progress
 */
export function crawlFailureSummary(progress, logDir) {
  const lines = ['page audit: the crawl stopped before it finished'];
  const apps = Object.entries(progress?.apps ?? {});
  if (!apps.length) lines.push('  no page was reached (the progress file is missing or empty): see the sign-in / stack lines above');
  for (const [app, a] of apps) lines.push(`  ${app}: ${a.snapshots} snapshots taken, last page ${a.last ? `${a.last.page} at ${a.last.viewport}` : 'none'}`);
  lines.push(`  ${progress?.retries ?? 0} pages retried after a 5xx or 429`);
  if (logDir) lines.push(`  service logs: ${logDir}`);
  return capLines(lines.join('\n'));
}
