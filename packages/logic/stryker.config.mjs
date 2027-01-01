// @ts-nocheck
// Owned by Track T (plan Task 13). Mutates @wb/logic; tests are R's unit tests plus T's in-process suites.
// STRYKER_TESTS=t runs T's suites only (report only: also STRYKER_BREAK=0).
import { globSync } from "node:fs";

const tOnly = process.env.STRYKER_TESTS === "t";
// The tap runner globs with `glob`, which has no "!" negation, so the files are listed here.
// src/eval/limits.test.ts holds a copy-cost test that passes uninstrumented but fails in Stryker's instrumented dry
// run (instrumentation slows the copy loop); excluded as a scope decision, reported to the coordinator.
const list = (pattern, skip = []) => globSync(pattern).filter((f) => !skip.some((re) => re.test(f))).sort();
// src/rules/invoice-speed.test.ts (R's CPU-budget test for 5,000 rows) fails the same way: excluded, same reason.
const rTests = list("src/**/*.test.ts", [/src\/eval\/limits\.test\.ts$/, /src\/rules\/invoice-speed\.test\.ts$/]);
const tTests = list("../rules-tests/src/{oracle,parity,fuzz,code}/**/*.test.ts", [
  /parity\/chromium\.test\.ts$/,
  /fuzz\/(leak|gate)\.test\.ts$/,
]);
const out = `../../.test-results/stryker${tOnly ? "-t" : ""}`;
export default {
  testRunner: "tap",
  plugins: ["@stryker-mutator/tap-runner"],
  tap: { testFiles: tOnly ? tTests : [...rTests, ...tTests], nodeArgs: ["--test-reporter=tap"] },
  // STRYKER_MUTATE="src/eval/**/*.ts" narrows a run to one area; incremental mode keeps finished mutants between
  // runs, so the full score can be built up in slices at quiet times (the full run is hours at this box's load).
  mutate: [...(process.env.STRYKER_MUTATE ?? "src/**/*.ts").split(","), "!src/**/*.test.ts", "!src/parity/**"],
  incremental: true,
  incrementalFile: `${out}/incremental.json`,
  inPlace: true, // @wb/rules-tests resolves @wb/logic via the workspace symlink; a sandbox copy would not be seen
  coverageAnalysis: "all",
  concurrency: Number(process.env.STRYKER_CONCURRENCY ?? 2),
  timeoutMS: 10000,
  timeoutFactor: 2,
  thresholds: { high: 95, low: 90, break: Number(process.env.STRYKER_BREAK ?? 90) },
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: `${out}/index.html` },
  jsonReporter: { fileName: `${out}/mutation.json` },
};
