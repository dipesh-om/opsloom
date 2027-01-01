import { PlatformHttpError, type CheckFailure } from "@wb/types";
import { keyShown, mismatchMessage } from "./checklist.ts";

// The take-action dialog's state after a press (spec 2a): what the server's answer asks of the person, as plain data so it is tested without a browser.

export type ActionProblem =
  | { kind: "none" }
  | { kind: "warnings"; warnings: CheckFailure[] }
  | { kind: "failed"; failures: CheckFailure[]; warnings: CheckFailure[] }
  | { kind: "precheck"; key?: string; message: string }
  | { kind: "row_changed" }
  | { kind: "form" } // invalid_form: the fields show it
  | { kind: "error"; message: string };

export interface ActionView {
  problem: ActionProblem;
  /** "I have reviewed the warnings" is ticked */
  reviewed: boolean;
  /** a request is in flight */
  pending: boolean;
}

export const initialActionView: ActionView = { problem: { kind: "none" }, reviewed: false, pending: false };

export type ActionEvent =
  | { type: "press" } // a request starts
  | { type: "refused"; error: unknown } // the server's 4xx (a PlatformHttpError) or any thrown value
  | { type: "validation_failed" } // the browser refused the form before any request was sent
  | { type: "form_changed" }
  | { type: "review"; checked: boolean }
  | { type: "preview_clean" }; // "Check again" reported no failed step

const listOf = (details: unknown, field: string): CheckFailure[] => {
  const list = (details as Record<string, unknown> | undefined)?.[field];
  return Array.isArray(list) ? (list as CheckFailure[]) : [];
};

export function problemOf(error: unknown): ActionProblem {
  if (error instanceof PlatformHttpError) {
    switch (error.code) {
      case "warnings_unconfirmed":
        return { kind: "warnings", warnings: listOf(error.details, "warnings") };
      case "checks_failed": {
        const all = listOf(error.details, "failures");
        return { kind: "failed", failures: all.filter((f) => f.severity === "block"), warnings: all.filter((f) => f.severity !== "block") };
      }
      case "precheck_failed": {
        const d = (error.details ?? {}) as { key?: string; message?: string };
        return { kind: "precheck", ...(d.key ? { key: d.key } : {}), message: d.message ?? error.message };
      }
      case "row_changed":
        return { kind: "row_changed" };
      case "invalid_form":
        return { kind: "form" };
      case "type_mismatch":
        return { kind: "error", message: mismatchMessage(error.details, error.message) };
      default:
        return { kind: "error", message: error.message };
    }
  }
  return { kind: "error", message: error instanceof Error ? error.message : "The action failed" };
}

export function actionReducer(view: ActionView, event: ActionEvent): ActionView {
  switch (event.type) {
    case "press":
      return { ...view, pending: true };
    case "refused":
      return { problem: problemOf(event.error), reviewed: false, pending: false };
    case "validation_failed":
      return initialActionView;
    case "form_changed":
    case "preview_clean":
      return { ...initialActionView, pending: view.pending };
    case "review":
      return { ...view, reviewed: event.checked };
  }
}

/** Whether the action button is enabled. `formReady` is false while a form is still loading. */
export function canPress(view: ActionView, formReady: boolean): boolean {
  if (!formReady || view.pending) return false;
  switch (view.problem.kind) {
    case "failed":
    case "precheck":
      return false;
    case "warnings":
      return view.reviewed;
    default:
      return true;
  }
}

/** `confirmWarnings` for the next request: true only when warnings are shown and ticked. */
export function confirmsWarnings(view: ActionView): boolean {
  return view.problem.kind === "warnings" && view.reviewed;
}

/** What `ActionProblems` lists, as data: every failure and warning with the status it carries (`data-status`), a precheck included. */
export function findingsOf(problem: ActionProblem): { status: "failed" | "warned"; lines: { text: string; key?: string }[] }[] {
  const list = (status: "failed" | "warned", items: CheckFailure[]) => (items.length ? [{ status, lines: items.map((f) => ({ text: f.message })) }] : []);
  switch (problem.kind) {
    case "warnings":
      return list("warned", problem.warnings);
    case "failed":
      return [...list("failed", problem.failures), ...list("warned", problem.warnings)];
    case "precheck":
      return [{ status: "failed", lines: [{ text: `A check with another system did not pass${problem.message ? `: ${problem.message}` : ""}`, ...(keyShown(problem.key) ? { key: problem.key } : {}) }] }];
    default:
      return [];
  }
}
