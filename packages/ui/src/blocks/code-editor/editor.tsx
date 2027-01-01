"use client";

// Monaco, loaded from the local `monaco-editor` package (no CDN). Browser-only: this file is imported through
// `next/dynamic` with `ssr: false` (index.tsx), never directly. Generic: it knows a language, a value, TypeScript
// declarations for autocomplete and markers to draw; what those mean is the caller's business.
import * as React from "react";
// The full entry on purpose: monaco-editor 0.57 ships no `edcore.main`, and `editor.api` plus the TypeScript
// contribution alone would lack the suggest, hover and marker widgets. It is only loaded by the lazy chunk.
import * as monaco from "monaco-editor";
import Editor, { loader } from "@monaco-editor/react";
import { useThemeToggle } from "../theme-toggle";
import { Skeleton } from "../../components/skeleton";
import { configureTypeScript, toMonacoMarkers, type CodeDeclaration, type CodeMarker, type MonacoLike, DEFAULT_HEIGHT } from "./typescript";

loader.config({ monaco });

// The workers are bundled from the package (Turbopack and webpack both understand `new Worker(new URL(...))`).
if (typeof self !== "undefined") {
  (self as unknown as { MonacoEnvironment: { getWorker: (id: string, label: string) => Worker } }).MonacoEnvironment = {
    getWorker(_id, label) {
      if (label === "typescript" || label === "javascript") {
        return new Worker(new URL("monaco-editor/language/typescript/ts.worker.js", import.meta.url), { type: "module" });
      }
      return new Worker(new URL("monaco-editor/editor/editor.worker.js", import.meta.url), { type: "module" });
    },
  };
}

const MARKER_OWNER = "wb-code-editor";

export type MonacoApi = typeof monaco;
export type MonacoEditor = monaco.editor.IStandaloneCodeEditor;

export interface CodeEditorProps {
  /** The model's language, fixed at mount (changing it later does nothing; remount with a `key`). */
  language: string;
  /**
   * The initial text only: the editor is uncontrolled, so later changes to this prop are ignored. Remount with a `key`
   * to reset the text from outside.
   */
  value: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
  /**
   * TypeScript declaration files for autocomplete and checking; `null`/omitted leaves the language service unconfigured.
   * They configure `typescriptDefaults` only, so they apply to TypeScript models; a JavaScript model gets them only
   * through a caller-wired checker (see `onMount`). `configureTypeScript` writes the page-global `typescriptDefaults`:
   * with several editors on a page the last one to configure wins, and libraries it added persist after unmount.
   */
  declarations?: readonly CodeDeclaration[] | null;
  markers?: readonly CodeMarker[];
  height?: string;
  ariaLabel?: string;
  /** The model's URI (default `inmemory://wb/code`); give each editor of a page its own. */
  path?: string;
  /**
   * An escape hatch for language-service wiring only the caller knows (extra models, providers): called once the editor
   * is mounted, after the declarations are applied; the returned function runs on unmount.
   */
  onMount?: (ctx: { editor: MonacoEditor; monaco: MonacoApi }) => void | (() => void);
}

// Uncontrolled on purpose: a controlled `value` lags the keystrokes by a render, and the wrapper would write the
// stale text back into the model (dropping and reordering typed characters).
export default function CodeEditorInner({ language, value, onChange, readOnly = false, declarations, markers, height = DEFAULT_HEIGHT, ariaLabel = "Code", path = "inmemory://wb/code", onMount }: CodeEditorProps) {
  const { isDark } = useThemeToggle();
  const [mounted, setMounted] = React.useState<{ editor: MonacoEditor; api: MonacoApi } | null>(null);
  const onMountRef = React.useRef(onMount);
  React.useEffect(() => {
    onMountRef.current = onMount;
  });

  React.useEffect(() => {
    if (!mounted || !declarations) return;
    configureTypeScript(mounted.api as unknown as MonacoLike, declarations);
  }, [mounted, declarations]);

  React.useEffect(() => {
    const model = mounted?.editor.getModel();
    if (!mounted || !model) return;
    mounted.api.editor.setModelMarkers(model, MARKER_OWNER, toMonacoMarkers(markers ?? [], mounted.api.MarkerSeverity));
  }, [mounted, markers]);

  React.useEffect(() => {
    if (!mounted) return;
    return onMountRef.current?.({ editor: mounted.editor, monaco: mounted.api }) ?? undefined;
  }, [mounted]);

  return (
    <div className="overflow-hidden rounded-md border" style={{ height }} data-testid="code-editor">
      <Editor
        height="100%"
        path={path}
        defaultLanguage={language}
        theme={isDark ? "vs-dark" : "vs"}
        defaultValue={value}
        loading={<Skeleton className="h-full w-full" />}
        onChange={(v) => onChange(v ?? "")}
        onMount={(editor, api) => setMounted({ editor, api })}
        options={{
          readOnly,
          minimap: { enabled: false },
          fontSize: 13,
          scrollBeyondLastLine: false,
          automaticLayout: true,
          tabSize: 2,
          ariaLabel,
          fixedOverflowWidgets: true,
        }}
      />
    </div>
  );
}
