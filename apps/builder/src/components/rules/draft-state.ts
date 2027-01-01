// The rule page's local state (pure: imported by the page and `node --test`). The reducer holds the edited fields,
// the save status and the problems the server sent back with the autosave response.
//
// Every edit bumps `gen`. The page pushes the same edit to the autosave (`useSaveDraft`), which saves one at a time
// and debounces. A response carries the generation it was saved for: only the newest one marks the draft saved and
// brings its problems; an older one never touches the fields (they are never replaced by a response) and is ignored.
import type {
  Problem, RuleDefinition, RuleDetailDTO, RuleDraftSaveRequest, RuleInputDecl, RuleKind, RuleOutputDecl, RuleParamDecl, RuleTest, RuleType,
} from "@wb/types";

export type DraftFields = {
  name: string;
  description: string | null;
  inputs: Record<string, RuleInputDecl>;
  params: Record<string, RuleParamDecl>;
  body: unknown;
  output: RuleOutputDecl;
  tests: RuleTest[];
};

export type SaveStatus = "saved" | "saving" | "unsaved" | "error";

export type DraftState = {
  fields: DraftFields;
  /** Counts edits; 0 = nothing edited yet. */
  gen: number;
  status: SaveStatus;
  error: string | null;
  /** Problems the server reported for the newest saved generation. */
  serverProblems: Problem[];
};

export type DraftAction =
  | { type: "edit"; patch: Partial<DraftFields> }
  | { type: "saving"; gen: number }
  | { type: "saved"; gen: number; problems: Problem[] }
  | { type: "failed"; gen: number; message: string };

const DEFAULT_BODY: Record<RuleKind, unknown> = {
  expression: null,
  decision_table: { hitPolicy: "first", inputs: [], outputs: [], rows: [], default: null },
  term_list: { lines: [], round: null },
  code: { language: "js", source: "(input) => 0" },
};

/** Fields of a rule that has no version yet. */
export function emptyFields(kind: RuleKind, name: string): DraftFields {
  return { name, description: null, inputs: {}, params: {}, body: DEFAULT_BODY[kind], output: { type: "number" }, tests: [] };
}

/** The draft, else the newest version, else an empty definition. */
export function fieldsOfDetail(detail: RuleDetailDTO): DraftFields {
  const v = detail.draft ?? detail.versions[0];
  if (!v) return emptyFields(detail.rule.kind, detail.rule.name);
  return { name: detail.rule.name, description: detail.rule.description, inputs: v.inputs, params: v.params, body: v.body, output: v.output, tests: v.tests };
}

export const initDraft = (fields: DraftFields): DraftState => ({ fields, gen: 0, status: "saved", error: null, serverProblems: [] });

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function draftReducer(state: DraftState, action: DraftAction): DraftState {
  switch (action.type) {
    case "edit": {
      const changed = (Object.keys(action.patch) as (keyof DraftFields)[]).some((k) => !same(state.fields[k], action.patch[k]));
      if (!changed) return state;
      return { ...state, fields: { ...state.fields, ...action.patch }, gen: state.gen + 1, status: "unsaved", error: null, serverProblems: [] };
    }
    case "saving":
      // `error` too: a retry (flush) re-runs the same generation.
      return action.gen === state.gen && (state.status === "unsaved" || state.status === "error") ? { ...state, status: "saving", error: null } : state;
    case "saved":
      // A response for an older edit says nothing about what is on screen now.
      return action.gen === state.gen ? { ...state, status: "saved", error: null, serverProblems: action.problems } : state;
    case "failed":
      return action.gen === state.gen ? { ...state, status: "error", error: action.message, serverProblems: [] } : state;
  }
}

export function statusText(s: Pick<DraftState, "status" | "error">): string {
  switch (s.status) {
    case "saved": return "Saved";
    case "saving": return "Saving…";
    case "unsaved": return "Unsaved changes";
    case "error": return s.error ? `Not saved: ${s.error}` : "Not saved";
  }
}

export function toSaveRequest(f: DraftFields): RuleDraftSaveRequest {
  return { name: f.name, description: f.description, inputs: f.inputs, params: f.params, body: f.body, output: f.output, tests: f.tests };
}

/** The definition `validateRule` checks (the body is unvalidated until it says so). */
export function definitionOf(kind: RuleKind, f: DraftFields): RuleDefinition {
  return { kind, inputs: f.inputs, params: f.params, body: f.body, output: f.output, tests: f.tests } as RuleDefinition;
}

/** Renames a key in place (order kept). `null`: the new name is empty or taken; the same name returns the map. */
export function renameKey<T>(map: Record<string, T>, from: string, to: string): Record<string, T> | null {
  if (from === to) return map;
  if (to === "" || Object.hasOwn(map, to)) return null;
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k === from ? to : k, v]));
}

export type ParsedValue = { ok: true; value: unknown } | { ok: false; error: string };

/** Reads the text of a default or param value as `type`. Empty text is no value. */
export function parseDefault(type: RuleType, text: string): ParsedValue {
  const t = text.trim();
  if (t === "") return { ok: true, value: undefined };
  if (typeof type === "object") {
    try {
      return { ok: true, value: JSON.parse(t) as unknown };
    } catch {
      return { ok: false, error: "Not valid JSON" };
    }
  }
  switch (type) {
    case "number":
    case "currency": {
      const n = Number(t);
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, error: "Not a number" };
    }
    case "boolean":
      return t === "true" || t === "false" ? { ok: true, value: t === "true" } : { ok: false, error: "Use true or false" };
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(t) ? { ok: true, value: t } : { ok: false, error: "Use YYYY-MM-DD" };
    default:
      return { ok: true, value: text };
  }
}

/** The text shown for a default or param value. */
export function valueText(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

const JSON_KEYS = ["inputs", "params", "body", "output", "tests"] as const;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const isType = (t: unknown) => typeof t === "string" || (typeof t === "object" && t !== null);

/** The definition text of the JSON tab: the fields the form edits, except name and description. */
export function jsonTabText(f: DraftFields): string {
  return JSON.stringify({ inputs: f.inputs, params: f.params, body: f.body, output: f.output, tests: f.tests }, null, 2);
}

export type JsonTabResult = { ok: true; patch: Partial<DraftFields> } | { ok: false; error: string };

/** Text from the JSON tab to a patch. Shape problems of the definition itself show as problems (`validateRule`), not here. */
export function parseJsonTab(text: string): JsonTabResult {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (!isObject(v)) return { ok: false, error: "The definition must be a JSON object" };
  const unknown = Object.keys(v).filter((k) => !(JSON_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) return { ok: false, error: `Unknown field "${unknown[0]}" (the kind and key cannot be changed here)` };
  for (const key of ["inputs", "params"] as const) {
    if (!(key in v)) continue;
    const map = v[key];
    if (!isObject(map)) return { ok: false, error: `${key} must be an object` };
    for (const [name, decl] of Object.entries(map)) {
      if (!isObject(decl) || !isType(decl.type)) return { ok: false, error: `${key}.${name} must be an object with a "type"` };
    }
  }
  if ("output" in v && !(isObject(v.output) && isType(v.output.type))) return { ok: false, error: "output must be {\"type\": …}" };
  if ("tests" in v && !Array.isArray(v.tests)) return { ok: false, error: "tests must be a list" };
  return { ok: true, patch: v as Partial<DraftFields> };
}
