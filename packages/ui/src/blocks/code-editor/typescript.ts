// The Monaco-free part of the code editor block (imported by node tests): the shapes the block takes as props and the
// two pure translations onto Monaco (TypeScript language-service setup, marker conversion). Monaco's own namespace is
// reached through the narrow interfaces below, so nothing here imports `monaco-editor`.

/** One ambient TypeScript declaration file offered to the editor's autocomplete and type checking. */
export interface CodeDeclaration {
  /** A file URI for the declaration, e.g. `file:///types.d.ts`; distinct declarations need distinct paths. */
  path: string;
  content: string;
}

/** One error/warning/info squiggle, 1-based lines and columns (Monaco's own convention). */
export interface CodeMarker {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  message: string;
  severity: "error" | "warning" | "info";
}

/** What `configureTypeScript` needs of one language-service defaults object (monaco.typescript.typescriptDefaults). */
export interface LanguageDefaultsLike {
  setCompilerOptions(options: Record<string, unknown>): void;
  setDiagnosticsOptions(options: Record<string, unknown>): void;
  setExtraLibs(libs: { content: string; filePath?: string }[]): void;
  setEagerModelSync(value: boolean): void;
  setModeConfiguration(mode: Record<string, boolean>): void;
}

export interface MonacoLike {
  typescript: {
    typescriptDefaults: LanguageDefaultsLike;
    javascriptDefaults: LanguageDefaultsLike;
    ScriptTarget: { ES2022: number };
    ModuleKind: { ESNext: number };
  };
}

/** Strict TypeScript with ES2022 and `declarations` as the only libraries beyond it (no DOM), diagnostics on. */
export function configureTypeScript(monaco: MonacoLike, declarations: readonly CodeDeclaration[]): void {
  const { typescriptDefaults: ts, ScriptTarget, ModuleKind } = monaco.typescript;
  ts.setCompilerOptions({
    strict: true,
    noEmit: true,
    allowNonTsExtensions: true,
    target: ScriptTarget.ES2022,
    module: ModuleKind.ESNext,
    lib: ["es2022"],
    types: [],
  });
  ts.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false, noSuggestionDiagnostics: true });
  ts.setEagerModelSync(true);
  ts.setExtraLibs(declarations.map((d) => ({ content: d.content, filePath: d.path })));
}

export interface MarkerSeverityLike {
  Error: number;
  Warning: number;
  Info: number;
}

/** A marker as Monaco's `setModelMarkers` takes it. */
export interface MonacoMarker {
  severity: number;
  message: string;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export function toMonacoMarkers(markers: readonly CodeMarker[], severity: MarkerSeverityLike): MonacoMarker[] {
  const by = { error: severity.Error, warning: severity.Warning, info: severity.Info };
  return markers.map((m) => ({
    severity: by[m.severity],
    message: m.message,
    startLineNumber: m.startLine,
    startColumn: m.startColumn,
    endLineNumber: m.endLine,
    endColumn: m.endColumn,
  }));
}

/** The editor's default height, shared with the loading skeleton so the page does not jump when Monaco arrives. */
export const DEFAULT_HEIGHT = "26rem";
