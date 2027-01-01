import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { configureTypeScript, toMonacoMarkers, type MonacoLike } from "./typescript.ts";

describe("[builder-ui] code editor block", () => {
  test("configureTypeScript sets strict TS, diagnostics on and the declarations as extra libs", () => {
    const calls: Record<string, unknown> = {};
    const defaults = {
      setCompilerOptions: (o: unknown) => (calls.compiler = o),
      setDiagnosticsOptions: (o: unknown) => (calls.diagnostics = o),
      setExtraLibs: (l: unknown) => (calls.libs = l),
      setEagerModelSync: (b: boolean) => (calls.eager = b),
      setModeConfiguration: () => undefined,
    };
    const monaco = { typescript: { typescriptDefaults: defaults, javascriptDefaults: defaults, ScriptTarget: { ES2022: 9 }, ModuleKind: { ESNext: 99 } } } as unknown as MonacoLike;
    configureTypeScript(monaco, [{ path: "file:///a.d.ts", content: "interface A {}" }, { path: "file:///b.d.ts", content: "interface B {}" }]);
    assert.deepEqual(calls.libs, [{ content: "interface A {}", filePath: "file:///a.d.ts" }, { content: "interface B {}", filePath: "file:///b.d.ts" }]);
    assert.equal((calls.compiler as { strict: boolean }).strict, true);
    assert.deepEqual(calls.diagnostics, { noSemanticValidation: false, noSyntaxValidation: false, noSuggestionDiagnostics: true });
    assert.equal(calls.eager, true);
  });

  test("markers map onto Monaco's line/column names and severities", () => {
    const out = toMonacoMarkers(
      [{ startLine: 2, startColumn: 3, endLine: 2, endColumn: 8, message: "bad", severity: "warning" }],
      { Error: 8, Warning: 4, Info: 2 },
    );
    assert.deepEqual(out, [{ severity: 4, message: "bad", startLineNumber: 2, startColumn: 3, endLineNumber: 2, endColumn: 8 }]);
  });
});
