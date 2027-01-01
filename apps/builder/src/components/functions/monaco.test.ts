import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  flattenMessage, fromShadowOffset, functionDeclarations, globalDeclarations, shadowSource, silenceJavascript, toProblem, toShadowOffset, WRAP_PREFIX,
} from "./monaco.ts";

describe("[builder-ui] function editor typing seam", () => {
  test("the generated declarations become one global extra lib for the editor block", () => {
    assert.deepEqual(functionDeclarations("export interface Input { a: number }\ndeclare function main(input: Input): void;\n"), [
      { path: "file:///wb-function.d.ts", content: "interface Input { a: number }\ndeclare function main(input: Input): void;\n" },
    ]);
  });

  test("silenceJavascript turns the built-in JavaScript service off", () => {
    const calls: Record<string, unknown> = {};
    silenceJavascript({ typescript: { javascriptDefaults: { setDiagnosticsOptions: (o) => (calls.diagnostics = o), setModeConfiguration: (m) => (calls.mode = m) } } });
    assert.deepEqual(calls.diagnostics, { noSemanticValidation: true, noSyntaxValidation: true, noSuggestionDiagnostics: true });
    assert.equal((calls.mode as Record<string, boolean>).completionItems, false);
    assert.equal((calls.mode as Record<string, boolean>).diagnostics, false);
  });

  test("declarations lose their top-level export so they are global", () => {
    assert.equal(globalDeclarations("export interface A {}\nexport type B = 1;\n  export const x = 1;\nexport declare const y: 1;"), "interface A {}\ntype B = 1;\n  export const x = 1;\ndeclare const y: 1;");
  });

  test("the shadow source wraps the code and offsets map both ways", () => {
    const code = "(input, h) => ({})";
    const shadow = shadowSource(code);
    assert.ok(shadow.startsWith(WRAP_PREFIX));
    assert.equal(shadow.slice(toShadowOffset(0), toShadowOffset(code.length)), code);
    assert.equal(fromShadowOffset(toShadowOffset(5), code.length), 5);
    assert.equal(fromShadowOffset(0, code.length), 0);
    assert.equal(fromShadowOffset(toShadowOffset(code.length) + 10, code.length), code.length);
  });

  test("a diagnostic becomes a problem with plain text, line and column", () => {
    const code = "(input, h) => ({\n  ok: input.amout > 0 })";
    const start = code.indexOf("amout");
    const p = toProblem(
      { start: toShadowOffset(start), length: 5, code: 2339, category: 1, messageText: "Property 'amout' does not exist on type 'Input'." },
      code,
    );
    assert.deepEqual(p, { message: "Property 'amout' does not exist on type 'Input'.", code: 2339, severity: "error", startLine: 2, startColumn: 13, endLine: 2, endColumn: 18 });
  });

  test("message chains flatten and nothing is treated as markup", () => {
    assert.equal(flattenMessage({ messageText: "outer", next: [{ messageText: "inner <b>x</b>", next: [{ messageText: "deepest" }] }] }), "outer\n  inner <b>x</b>\n    deepest");
  });

  test("diagnostics with no location or in the wrapper stay on the first line", () => {
    const p = toProblem({ start: 2, length: 3, code: 2322, category: 1, messageText: "Type mismatch" }, "() => 1");
    assert.equal(p.startLine, 1);
    assert.equal(p.startColumn, 1);
  });
});
