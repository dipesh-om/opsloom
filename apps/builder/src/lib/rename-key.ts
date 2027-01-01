import type { RenameKeyResult } from "@wb/types";

const COUNT_LABEL: Record<string, [one: string, many: string]> = {
  stateColumnLocks: ["column lock", "column locks"],
  fourEyes: ["four-eyes rule", "four-eyes rules"],
  stateTimers: ["timer", "timers"],
  onPrecheckFailure: ["check-failure fallback", "check-failure fallbacks"],
  emitterFallbacks: ["emitter fallback", "emitter fallbacks"],
  invokers: ["signal invoker", "signal invokers"],
  testSamples: ["test sample", "test samples"],
  schema: ["declaration", "declarations"],
  transitions: ["transition", "transitions"],
  emitters: ["emitter", "emitters"],
  startChecks: ["start-check set", "start-check sets"],
  startEffects: ["start-effect set", "start-effect sets"],
  inputFields: ["input field that fills it by name", "input fields that fill it by name"],
  functionBindings: ["function that is given the whole run", "functions that are given the whole run"],
  defaultPayloadEmitters: ["emitter that sends the whole run", "emitters that send the whole run"],
  forms: ["form that reads it", "forms that read it"],
};

/** A run variable key is read as `run.context.<key>` in a template, so it must be token-addressable; `run` and `context` are path prefixes and reserved (the server checks the same). */
export const RUN_VARIABLE_KEY_RE = /^(?!(?:run|context)$)[A-Za-z_][A-Za-z0-9_]*$/;

const phrase = (name: string, n: number) => {
  const l = COUNT_LABEL[name];
  return `${n} ${l ? l[n === 1 ? 0 : 1] : name}`;
};

const lines = (counts: Record<string, number>) =>
  Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => phrase(name, n));

/** What a rename does, in words: the references that move with the key, and those left on the old key (another version still uses it). */
export function describeRename(result: Pick<RenameKeyResult, "rewritten" | "kept">): { rewritten: string[]; kept: string[]; total: number } {
  const rewritten = lines(result.rewritten);
  return { rewritten, kept: lines(result.kept), total: Object.values(result.rewritten).reduce((a, n) => a + n, 0) };
}

/** The headline for the confirm step; `hasKept`: references exist that stay on the old key. */
export function renameHeadline(total: number, hasKept = false): string {
  if (total === 0 && hasKept) return "No references will change.";
  return total === 0 ? "Nothing else refers to the old key." : `${total} ${total === 1 ? "reference" : "references"} will change.`;
}
