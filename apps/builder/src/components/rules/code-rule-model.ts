// Pure parts of the code-rule editor (kept apart from the Monaco component so they test without a browser).
import { ruleDeclarations } from "@wb/logic";
import type { RuleDefinition } from "@wb/types";
import type { CodeDeclaration } from "@wb/ui/blocks/code-editor";
import { functionDeclarations } from "../functions/monaco.ts";

/**
 * The declaration text of a rule's definition. `definitionOf` hands back a fresh object each render, so callers key
 * on this text, not on the def. A malformed def (e.g. from the JSON tab) falls back to `last` (the last good text).
 */
export function safeRuleDeclarations(def: RuleDefinition, last = ""): string {
  try {
    return ruleDeclarations(def);
  } catch {
    return last;
  }
}

/** The model path (unique per rule) and the declarations for the given declaration text. */
export function codeRuleModel(ruleId: string, text: string): { path: string; declarations: CodeDeclaration[] } {
  return { path: `inmemory://wb/rule-${ruleId}.js`, declarations: text ? functionDeclarations(text) : [] };
}

export function codeSourceOf(body: unknown): string {
  const s = (body as { source?: unknown } | null)?.source;
  return typeof s === "string" ? s : "";
}
