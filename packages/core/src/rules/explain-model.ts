// The pure side of the explain sheets (ops and builder): what each line says, and the redaction of a trace. Everything shown comes from
// the server's answer as it is: an input the reader cannot see arrives as `{name, hidden: true}` and stays a name, and
// the server already cuts the trace when an input is hidden, and `visibleTrace` cuts it again whatever arrives. Nothing here asks for more.
import { isRecord, type RuleExplainDTO, type RuleTrace } from "@wb/types";

/** A value as short text: JSON, cut to 160 characters. */
export function showValue(v: unknown): string {
  if (v === undefined) return "";
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s.length > 160 ? `${s.slice(0, 157)}...` : s;
  } catch {
    return String(v);
  }
}

/** Where an input came from: a constant, or a column with who set it, how and when (as far as the history says). */
export function originText(origin: unknown): string {
  if (!isRecord(origin)) return "unknown origin";
  if (origin.const === true) return "constant";
  const parts = [`column ${String(origin.column ?? "?")}`];
  if (typeof origin.origin === "string") parts.push(`set by ${origin.origin}`);
  if (typeof origin.at === "string") parts.push(`at ${origin.at}`);
  if (typeof origin.actorId === "string") parts.push(`by ${origin.actorId}`);
  return parts.join(", ");
}

export type ExplainInputLine = { name: string; hidden: true } | { name: string; hidden: false; value: string; origin: string };

/** The answer's inputs as lines; a hidden one keeps only its name, whatever else the payload carried. */
export function explainInputs(result: RuleExplainDTO | null | undefined): ExplainInputLine[] {
  const inputs: unknown[] = Array.isArray(result?.inputs) ? result.inputs : [];
  return inputs.filter(isRecord).map((i) =>
    i.hidden === true ? { name: String(i.name), hidden: true } : { name: String(i.name), hidden: false, value: showValue(i.value), origin: originText(i.origin) },
  );
}

/** The server cuts the trace back to its value and errors when any input is hidden from the reader. */
export function traceWithheld(result: RuleExplainDTO | null | undefined): boolean {
  const inputs: unknown[] = Array.isArray(result?.inputs) ? result.inputs : [];
  return inputs.some((i) => isRecord(i) && i.hidden === true);
}

/** The trace to render: whole, or (an input hidden) only its rule, asOf, value and errors, never nodes, lines or calls. */
export function visibleTrace(result: RuleExplainDTO | null | undefined): RuleTrace | null {
  const t = result?.trace;
  if (typeof t !== "object" || t === null) return null;
  if (!traceWithheld(result)) return t;
  return { rule: t.rule, asOf: t.asOf, value: t.value, errors: t.errors } as unknown as RuleTrace;
}

/** What the explain route's error means to a person. */
export function explainErrorText(e: unknown): string {
  const code = isRecord(e) && typeof e.code === "string" ? e.code : null;
  if (code === "hidden_column") return "This value reads a column hidden from you, so it cannot be explained.";
  if (code === "not_found") return "That row was not found, or you cannot read it.";
  if (code === "rate_limited") return "Too many explain requests. Try again in a minute.";
  if (e instanceof Error && e.message.trim()) return e.message.trim();
  return "The value could not be explained.";
}
