// The seam between the function editor and the shared code editor block (@wb/ui/blocks/code-editor). Pure and Monaco-free at runtime (it is imported by node tests):
// everything Monaco-specific is reached through the narrow `MonacoLike` / `MonacoGlue` interfaces below, and the real
// `monaco-editor` namespace is handed in by code-editor.tsx through the block's `onMount`.
//
// A function's code is one JavaScript function expression (the sandbox evaluates `(${code})`), so it cannot be
// type-checked on its own: `input` and `h` would be implicit `any`. The check therefore runs on a hidden "shadow"
// TypeScript model, `const __wb_main: typeof main = (<code>\n);`, against the generated declarations (`Input`,
// `Output`, `Helpers`, `main`). Its diagnostics are mapped back onto the visible model; completions and hover are
// answered by the same shadow model.
import type { CodeDeclaration } from "@wb/ui/blocks/code-editor/typescript";
import type { TsProblem } from "./ts-problems-model.ts";

export type { TsProblem };

export const DECLARATIONS_PATH = "file:///wb-function.d.ts";
const SHADOW_URI = "file:///wb-function-check.ts";
export const WRAP_PREFIX = "const __wb_main: typeof main = (";
const WRAP_SUFFIX = "\n);";

/**
 * The generated declarations as global ambient declarations: the server's text is one module (`export interface
 * Input`), which an extra lib could not share with the shadow model, so the leading `export ` of a top-level
 * interface, type, class, declare, function or enum line is dropped.
 */
export function globalDeclarations(declarations: string): string {
  return declarations.replace(/^export (?=(?:declare|interface|type|class|enum|function|abstract|namespace)\b)/gm, "");
}

const OFF_MODE: Record<string, boolean> = {
  completionItems: false, hovers: false, documentSymbols: false, definitions: false, references: false, documentHighlights: false,
  rename: false, diagnostics: false, documentRangeFormattingEdits: false, signatureHelp: false, onTypeFormattingEdits: false,
  codeActions: false, inlayHints: false,
};

/** The generated declarations as the editor block's `declarations` prop (the block sets up strict TypeScript around them). */
export function functionDeclarations(declarations: string): CodeDeclaration[] {
  return [{ path: DECLARATIONS_PATH, content: globalDeclarations(declarations) }];
}

/** What `silenceJavascript` needs of the monaco namespace. */
export interface JavascriptDefaultsLike {
  javascriptDefaults: { setDiagnosticsOptions(options: Record<string, unknown>): void; setModeConfiguration(mode: Record<string, boolean>): void };
}

/**
 * NOTE: `javascriptDefaults` is global to the page (every JavaScript Monaco model shares it), so this silences all of them.
 * The visible model is JavaScript whose built-in language service is silenced: the shadow model answers for it (see the
 * file comment).
 */
export function silenceJavascript(monaco: { typescript: JavascriptDefaultsLike }): void {
  const js = monaco.typescript.javascriptDefaults;
  js.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true, noSuggestionDiagnostics: true });
  js.setModeConfiguration(OFF_MODE);
}

/** The text the shadow model holds for `code`. */
export const shadowSource = (code: string) => `${WRAP_PREFIX}${code}${WRAP_SUFFIX}`;
export const toShadowOffset = (offset: number) => WRAP_PREFIX.length + offset;
/** A shadow offset back in the code, clamped to it (a position in the wrapper maps to the nearest end of the code). */
export const fromShadowOffset = (offset: number, codeLength: number) => Math.min(codeLength, Math.max(0, offset - WRAP_PREFIX.length));

export interface DiagnosticChain {
  messageText: string;
  next?: DiagnosticChain[];
}
/** A TypeScript diagnostic as the language-service worker returns it (plain data). */
export interface RawDiagnostic {
  start?: number;
  length?: number;
  code: number;
  category: number;
  messageText: string | DiagnosticChain;
}

/** A diagnostic message chain as indented plain text (never markup). */
export function flattenMessage(m: string | DiagnosticChain, depth = 0): string {
  if (typeof m === "string") return m;
  const lines = [`${"  ".repeat(depth)}${m.messageText}`];
  for (const n of m.next ?? []) lines.push(flattenMessage(n, depth + 1));
  return lines.join("\n");
}

/** 1-based line and column of `offset` in `code`. */
function lineColumn(code: string, offset: number): { line: number; column: number } {
  const before = code.slice(0, offset);
  const line = before.split("\n").length;
  return { line, column: offset - (before.lastIndexOf("\n") + 1) + 1 };
}

const SEVERITY = new Map<number, TsProblem["severity"]>([[1, "error"], [0, "warning"]]);

/** A worker diagnostic as a problem located in `code`. One outside the code (in the wrapper) is placed at its start. */
export function toProblem(d: RawDiagnostic, code: string): TsProblem {
  const start = fromShadowOffset(d.start ?? 0, code.length);
  const end = Math.max(start, fromShadowOffset((d.start ?? 0) + (d.length ?? 0), code.length));
  const a = lineColumn(code, start);
  const b = lineColumn(code, end > start ? end : Math.min(code.length, start + 1));
  return {
    message: flattenMessage(d.messageText),
    code: d.code,
    severity: SEVERITY.get(d.category) ?? "info",
    startLine: a.line,
    startColumn: a.column,
    endLine: b.line,
    endColumn: b.column,
  };
}

// ---- The live check: shadow model, markers, completions, hover ------------------------------------------------

interface DisposableLike {
  dispose(): void;
}
interface UriLike {
  toString(): string;
}
interface PositionLike {
  lineNumber: number;
  column: number;
}
export interface TextModelLike {
  uri: UriLike;
  getValue(): string;
  setValue(value: string): void;
  getOffsetAt(p: PositionLike): number;
  getPositionAt(offset: number): PositionLike;
  getWordUntilPosition(p: PositionLike): { startColumn: number; endColumn: number };
  onDidChangeContent(listener: () => void): DisposableLike;
  dispose(): void;
}

interface WorkerClientLike {
  getSyntacticDiagnostics(fileName: string): Promise<RawDiagnostic[]>;
  getSemanticDiagnostics(fileName: string): Promise<RawDiagnostic[]>;
  getCompletionsAtPosition(fileName: string, offset: number): Promise<{ entries: { name: string; kind: string; sortText: string; insertText?: string }[] } | undefined>;
  getQuickInfoAtPosition(fileName: string, offset: number): Promise<{ displayParts?: { text: string }[]; textSpan: { start: number; length: number } } | undefined>;
}

export interface MonacoGlue {
  Uri: { parse(value: string): UriLike };
  editor: {
    getModel(uri: UriLike): TextModelLike | null;
    createModel(value: string, language: string, uri: UriLike): TextModelLike;
  };
  languages: {
    CompletionItemKind: Record<string, number>;
    registerCompletionItemProvider(language: string, provider: unknown): DisposableLike;
    registerHoverProvider(language: string, provider: unknown): DisposableLike;
  };
  typescript: { getTypeScriptWorker(): Promise<(...uris: UriLike[]) => Promise<WorkerClientLike>> };
}

const COMPLETION_KIND: Record<string, string> = {
  method: "Method", function: "Function", "local function": "Function", property: "Property", getter: "Property", setter: "Property",
  var: "Variable", let: "Variable", const: "Variable", "local var": "Variable", parameter: "Variable", class: "Class",
  interface: "Interface", keyword: "Keyword", module: "Module", enum: "Enum", type: "TypeParameter", alias: "Reference",
};

export interface Checker {
  /** Re-check now-ish (after the declarations changed). */
  refresh(): void;
  dispose(): void;
}

/**
 * Keeps the shadow model in step with `model`, publishes its diagnostics as problems (the editor draws them as markers)
 * (`null` while a check is pending), and answers completions and hover for `model` from it.
 */
export function attachChecker(monaco: MonacoGlue, model: TextModelLike, onProblems: (problems: TsProblem[] | null) => void, delayMs = 250): Checker {
  const uri = monaco.Uri.parse(SHADOW_URI);
  monaco.editor.getModel(uri)?.dispose();
  const shadow = monaco.editor.createModel(shadowSource(model.getValue()), "typescript", uri);
  const fileName = uri.toString();
  const client = () => monaco.typescript.getTypeScriptWorker().then((w) => w(uri));
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const check = async () => {
    const mine = ++seq;
    const code = model.getValue();
    try {
      const c = await client();
      const [syntactic, semantic] = await Promise.all([c.getSyntacticDiagnostics(fileName), c.getSemanticDiagnostics(fileName)]);
      // A newer edit or check superseded this one: its answer describes older text.
      if (disposed || mine !== seq) return;
      const problems = [...syntactic, ...semantic].map((d) => toProblem(d, code));
      onProblems(problems);
    } catch {
      // The language service is unavailable: leave the problems pending rather than claiming there are none.
      if (!disposed && mine === seq) onProblems(null);
    }
  };
  const schedule = () => {
    seq += 1;
    onProblems(null);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void check();
    }, delayMs);
  };

  const sub = model.onDidChangeContent(() => {
    shadow.setValue(shadowSource(model.getValue()));
    schedule();
  });
  schedule();

  const completions = monaco.languages.registerCompletionItemProvider("javascript", {
    triggerCharacters: ["."],
    async provideCompletionItems(m: TextModelLike, position: PositionLike) {
      if (m !== model) return { suggestions: [] };
      const word = model.getWordUntilPosition(position);
      const info = await (await client()).getCompletionsAtPosition(fileName, toShadowOffset(model.getOffsetAt(position)));
      const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
      return {
        suggestions: (info?.entries ?? []).map((e) => ({
          label: e.name,
          kind: monaco.languages.CompletionItemKind[COMPLETION_KIND[e.kind] ?? "Text"] ?? 18,
          insertText: e.insertText ?? e.name,
          sortText: e.sortText,
          range,
        })),
      };
    },
  });
  const hovers = monaco.languages.registerHoverProvider("javascript", {
    async provideHover(m: TextModelLike, position: PositionLike) {
      if (m !== model) return null;
      const info = await (await client()).getQuickInfoAtPosition(fileName, toShadowOffset(model.getOffsetAt(position)));
      const text = (info?.displayParts ?? []).map((p) => p.text).join("");
      if (!info || !text) return null;
      const from = model.getPositionAt(fromShadowOffset(info.textSpan.start, model.getValue().length));
      const to = model.getPositionAt(fromShadowOffset(info.textSpan.start + info.textSpan.length, model.getValue().length));
      return {
        range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column },
        contents: [{ value: `\`\`\`ts\n${text.replace(/`/g, "'")}\n\`\`\`` }],
      };
    },
  });

  return {
    refresh: schedule,
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      sub.dispose();
      completions.dispose();
      hovers.dispose();
      shadow.dispose();
    },
  };
}
