"use client";

// The function's code editor: the shared Monaco block (@wb/ui/blocks/code-editor) plus the function-specific typing.
// A function's code is one JavaScript function expression, so it is checked on a hidden shadow TypeScript model
// against the generated declarations (see monaco.ts); this file feeds the block the declarations, the problems as
// markers, and attaches the checker (completions, hover, diagnostics) through the block's `onMount`.
import * as React from "react";
import { CodeEditor as Editor, type CodeMarker } from "@wb/ui/blocks/code-editor";
import { attachChecker, functionDeclarations, silenceJavascript, type MonacoGlue, type TextModelLike, type TsProblem } from "./monaco";

export function CodeEditor({ value, onChange, readOnly, declarations, onProblems }: {
  value: string;
  onChange: (code: string) => void;
  readOnly: boolean;
  /** The generated declarations; `null` while they load (nothing is checked until they are there). */
  declarations: string | null;
  onProblems: (problems: TsProblem[] | null) => void;
}) {
  const [markers, setMarkers] = React.useState<CodeMarker[]>([]);
  const libs = React.useMemo(() => (declarations === null ? null : functionDeclarations(declarations)), [declarations]);
  const onProblemsRef = React.useRef(onProblems);
  React.useEffect(() => {
    onProblemsRef.current = onProblems;
  });

  // The editor handed over by the block once mounted. The checker is attached only after the declarations have
  // loaded (as before the move to the shared block), so nothing is checked, completed or hovered against a
  // half-configured language service.
  const [ctx, setCtx] = React.useState<{ editor: { getModel(): unknown }; monaco: unknown } | null>(null);
  const mount = React.useCallback((c: { editor: { getModel(): unknown }; monaco: unknown }) => {
    silenceJavascript(c.monaco as Parameters<typeof silenceJavascript>[0]);
    setCtx(c);
    return () => setCtx(null);
  }, []);

  const ready = libs !== null;
  const checker = React.useRef<{ refresh(): void } | null>(null);
  React.useEffect(() => {
    if (!ctx || !ready) return;
    const model = ctx.editor.getModel();
    if (!model) return;
    const c = attachChecker(ctx.monaco as unknown as MonacoGlue, model as unknown as TextModelLike, (found) => {
      if (found) setMarkers(found.map((x) => ({ startLine: x.startLine, startColumn: x.startColumn, endLine: x.endLine, endColumn: x.endColumn, message: x.message, severity: x.severity })));
      onProblemsRef.current(found);
    });
    checker.current = c;
    return () => {
      c.dispose();
      checker.current = null;
    };
  }, [ctx, ready]);
  // The check re-runs when the declarations change; the last answer stays drawn while a new one is pending.
  React.useEffect(() => {
    if (libs) checker.current?.refresh();
  }, [libs]);

  return (
    <Editor
      language="javascript"
      path="inmemory://wb/function-code.js"
      ariaLabel="Function code"
      value={value}
      readOnly={readOnly}
      onChange={onChange}
      declarations={libs}
      markers={markers}
      onMount={mount}
    />
  );
}
