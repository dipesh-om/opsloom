// Pure helpers of the function draft (the part of a version the editor edits and saves).
import type { FunctionTestCase, FunctionVersion, SaveFunctionVersionRequest } from "@wb/types";

export type FnDraft = SaveFunctionVersionRequest;

export const draftOf = (v: Pick<FunctionVersion, "inputSchema" | "outputSchema" | "code" | "tests">): FnDraft => ({
  inputSchema: v.inputSchema,
  outputSchema: v.outputSchema,
  code: v.code,
  tests: v.tests,
});

/** Identity of what the generated declarations depend on: the saved schemas (and the bindings the editor holds). */
export const typesRevision = (v: Pick<FnDraft, "inputSchema" | "outputSchema">): string => JSON.stringify([v.inputSchema, v.outputSchema]);

/** A new empty test case named after the next free `case N`. */
export function newTestCase(existing: readonly FunctionTestCase[]): FunctionTestCase {
  const taken = new Set(existing.map((t) => t.name));
  let n = existing.length + 1;
  while (taken.has(`case ${n}`)) n += 1;
  return { name: `case ${n}`, input: {}, expect: {} };
}

/** `tests` with the case at `index` replaced (or removed when `next` is null); the same array when nothing changes. */
export function withCase(tests: readonly FunctionTestCase[], index: number, next: FunctionTestCase | null): FunctionTestCase[] {
  if (index < 0 || index >= tests.length) return [...tests];
  return next === null ? tests.filter((_, i) => i !== index) : tests.map((t, i) => (i === index ? next : t));
}

/** The one-line summary of a test report: "2 passed" or "1 passed, 1 failed". */
export function reportSummary(results: readonly { ok: boolean }[]): string {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return failed === 0 ? `${passed} passed` : `${passed} passed, ${failed} failed`;
}

/** Pretty JSON for display and editing; `undefined` (no value) reads as an empty string. */
export function jsonText(value: unknown): string {
  return value === undefined ? "" : (JSON.stringify(value, null, 2) ?? "");
}

/** Parses editor text as JSON (blank = undefined). */
export function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  if (text.trim() === "") return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** The function key pattern (`POST /v1/workspaces/:ws/functions` answers `invalid_key` for anything else). */
export const FUNCTION_KEY_RE = /^[a-z][a-z0-9_]{1,40}$/;

/** The version shown: `?v=N` when a version has that number, else the draft, else the published one, else the newest. */
export function chooseFunctionVersion<T extends { id: string; version: number }>(
  versions: readonly T[],
  requested: number | undefined,
  draftId: string | null,
  publishedId: string | null,
): T | undefined {
  return (
    versions.find((v) => v.version === requested) ??
    versions.find((v) => v.id === draftId) ??
    versions.find((v) => v.id === publishedId) ??
    [...versions].sort((a, b) => b.version - a.version)[0]
  );
}

/** The test report inside a `tests_failed` error's details (`{report}`), when it has the expected shape. */
export function reportFromDetails(details: unknown): { ok: boolean; results: { name: string; ok: boolean; output?: unknown; error?: { code: "function_error" | "function_timeout" | "type_mismatch"; message: string }; diff?: string; durationMs: number }[] } | null {
  const report = (details as { report?: unknown } | null | undefined)?.report as { ok?: unknown; results?: unknown } | undefined;
  if (!report || typeof report.ok !== "boolean" || !Array.isArray(report.results)) return null;
  const results = report.results.filter((r): r is { name: string; ok: boolean; durationMs: number } => typeof r?.name === "string" && typeof r.ok === "boolean" && typeof r.durationMs === "number");
  return { ok: report.ok, results };
}
