"use client";

// The code-rule editor: the shared Monaco block with the rule's own declarations. The one checked editor on the
// page (spec §10); any other code shown is read-only. The checker is the functions editor's (`attachChecker`).
import * as React from "react";
import type { RuleDefinition } from "@wb/types";
import { CodeEditor, type CodeMarker } from "@wb/ui/blocks/code-editor";
import { codeRuleModel, codeSourceOf, safeRuleDeclarations } from "./code-rule-model";
import { attachChecker, silenceJavascript, type MonacoGlue, type TextModelLike, type TsProblem } from "../functions/monaco";

export function CodeRuleEditor({ ruleId, def, editable, onChange, onProblems }: {
  ruleId: string;
  def: RuleDefinition;
  editable: boolean;
  onChange: (body: { language: "js"; source: string }) => void;
  onProblems: (problems: TsProblem[] | null) => void;
}) {
  // `def` is rebuilt every render, so everything keys on the declaration TEXT: the declarations array (and the
  // re-check) only change when the text does. A malformed def keeps the last good text.
  const [lastGood, setLastGood] = React.useState("");
  const fresh = safeRuleDeclarations(def, lastGood);
  if (fresh !== lastGood) setLastGood(fresh);
  const text = fresh;
  const { path, declarations } = React.useMemo(() => codeRuleModel(ruleId, text), [ruleId, text]);
  const [markers, setMarkers] = React.useState<CodeMarker[]>([]);
  const onProblemsRef = React.useRef(onProblems);
  React.useEffect(() => {
    onProblemsRef.current = onProblems;
  });
  const checker = React.useRef<{ refresh(): void; dispose(): void } | null>(null);

  const mount = React.useCallback((c: { editor: { getModel(): unknown }; monaco: unknown }) => {
    const model = c.editor.getModel();
    if (!model) return;
    silenceJavascript(c.monaco as Parameters<typeof silenceJavascript>[0]);
    const ck = attachChecker(c.monaco as unknown as MonacoGlue, model as unknown as TextModelLike, (found) => {
      if (found) setMarkers(found.map((x) => ({ startLine: x.startLine, startColumn: x.startColumn, endLine: x.endLine, endColumn: x.endColumn, message: x.message, severity: x.severity })));
      onProblemsRef.current(found);
    });
    checker.current = ck;
    return () => {
      ck.dispose();
      checker.current = null;
    };
  }, []);
  // Re-check when the declarations (inputs, params, output) change.
  React.useEffect(() => {
    checker.current?.refresh();
  }, [text]);

  return (
    <div data-testid="rule-code-editor">
      <p className="mb-1 text-xs text-muted-foreground">Write plain JavaScript: type annotations are not allowed (the source is stored as JS).</p>
      <CodeEditor
        // "javascript", not the plan's "typescript": attachChecker registers its providers for 'javascript' only (the
        // functions editor's setup), and a 'typescript' model would be checked unwrapped by Monaco's own service,
        // giving spurious implicit-any errors. The stored body stays {language:'js', source}.
        language="javascript"
        path={path}
        ariaLabel="Rule code"
        value={codeSourceOf((def as { body?: unknown }).body)}
        readOnly={!editable}
        onChange={(source) => onChange({ language: "js", source })}
        declarations={declarations}
        markers={markers}
        onMount={mount}
      />
    </div>
  );
}
