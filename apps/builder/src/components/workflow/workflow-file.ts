// Export / import files (SP-T4): the file name of an export and the checks run on a picked file before it is sent.

/** The server refuses bigger bodies anyway; checking here gives a clear message instead of a network error. */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

export const exportFileName = (key: string, version: number): string => `${key.replace(/[^A-Za-z0-9_-]+/g, "_") || "workflow"}-v${version}.workflow.json`;

export type ParsedImport = { ok: true; document: Record<string, unknown>; key: string; name: string } | { ok: false; error: string };

/** Parses a file's text: JSON, an object with `format: "wb.workflow"`, a version this build reads. The server validates the rest. */
export function parseImportText(text: string, size = text.length): ParsedImport {
  if (size > MAX_IMPORT_BYTES) return { ok: false, error: "This file is larger than 5 MB." };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, error: "This is not a JSON file." };
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return { ok: false, error: "This is not a workflow export." };
  const d = doc as Record<string, unknown>;
  if (d.format !== "wb.workflow") return { ok: false, error: "This is not a workflow export." };
  if (d.formatVersion !== 1) return { ok: false, error: `Unsupported export version${typeof d.formatVersion === "number" ? ` ${d.formatVersion}` : ""}; this builder reads version 1.` };
  const wf = (d.workflow ?? {}) as { key?: unknown; name?: unknown };
  return { ok: true, document: d, key: typeof wf.key === "string" ? wf.key : "", name: typeof wf.name === "string" ? wf.name : "" };
}
