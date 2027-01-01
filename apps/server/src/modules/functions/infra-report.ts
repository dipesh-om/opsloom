/**
 * True when a test report failed only because the function runner did, not the function: every failed test carries the host's `infra` flag
 * (a worker that did not start, a call that waited too long for one, a closed host). A report with any test that ran and failed is the
 * function's own failure, even if other tests hit the runner. The flag is not part of the report's schema, so it is read here.
 */
export function reportFailedOnInfra(report: { ok: boolean; results: ReadonlyArray<{ ok: boolean; error?: unknown }> }): boolean {
  const onInfra = (r: { error?: unknown }) => (r.error as { infra?: unknown } | undefined)?.infra === true;
  const failed = report.results.filter((r) => !r.ok);
  return !report.ok && failed.length > 0 && failed.every(onInfra);
}
