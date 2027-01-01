"use client";

// The shared code editor (Monaco). Client-only: Monaco is large and browser-only, so it is a separate chunk that is
// never rendered on the server. Import as `@wb/ui/blocks/code-editor`. Types and the pure helpers live in
// ./typescript (no Monaco import) so node tests can use them.
import dynamic from "next/dynamic";
import { Skeleton } from "../../components/skeleton";
import type { CodeEditorProps } from "./editor";
import { DEFAULT_HEIGHT } from "./typescript";

export type { CodeEditorProps, MonacoApi, MonacoEditor } from "./editor";
export type { CodeDeclaration, CodeMarker } from "./typescript";

export const CodeEditor = dynamic<CodeEditorProps>(() => import("./editor"), {
  ssr: false,
  loading: () => <Skeleton className="w-full rounded-md" style={{ height: DEFAULT_HEIGHT }} />,
});
