// [tables] EXPLAIN parity of the readable-physical-names flip (Track A Task 13).
//
// Intent: after the flip, `EXPLAIN (costs off)` of the list/facet statements (see query_plans.perf-spec.ts, which owns the
// 1M-row plan assertions) must equal the PRE-FLIP plans up to names and the guard's one-time-filter `Result` node: same node
// types, same index choices. The baseline is a normalized fixture captured at the pre-flip commit (c4edafbc^).
//
// TODO(track A, Task 13): skipped. The fixture needs the pre-flip plans, which can only be captured by running scripts/perf-explain.mjs
// on a 1M-row seed (seed-1m.mjs) at the pre-flip commit; this task may use neither a second git worktree nor the 1M seed.
// To enable: capture `.test-results/plans-preflip.json` there ({ [caseName]: normalized node list }), commit it as
// apps/server/test/perf/fixtures/query_plans.baseline.json, and replace the body below with a comparison against the
// normalized plans of query_plans.perf-spec.ts (strip names, drop the `Result` node whose only content is the guard's One-Time Filter).

describe.skip('[tables] EXPLAIN parity with the pre-flip plans (baseline fixture not captured, see TODO above)', () => {
  test.todo('every list and facet plan has the same node types and index choices as the pre-flip baseline');
});
