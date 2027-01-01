// The states of one CSV import as the person sees it: pick a file, upload it, check it (a dry run), import it, or fail and retry.
// A pure reducer.
//
// Every request carries a ticket; an answer whose ticket is not the current attempt's is dropped, so a cancelled upload can
// never turn into an import and an old answer can never overwrite a newer attempt. The signed upload URL and token are used
// once inside the component and never enter this state (only the object `path` does, which is not a credential).
type PickedFile = { name: string; size: number };

export type UploadState =
  | { kind: "idle" }
  | { kind: "picked"; file: PickedFile }
  | { kind: "uploading"; file: PickedFile; stage: "signing" | "sending"; ticket: number; sent: number }
  | { kind: "uploaded"; file: PickedFile; path: string }
  | { kind: "checking"; file: PickedFile; path: string; ticket: number }
  /** The dry run answered: `summary` is its counts as text. Nothing was written. */
  | { kind: "checked"; file: PickedFile; path: string; summary: string }
  | { kind: "importing"; file: PickedFile; path: string; ticket: number }
  | { kind: "imported"; file: PickedFile; runId: string }
  /** `path` is set when the file was uploaded and only the check or import was refused: a retry asks again without uploading again. */
  | { kind: "failed"; file: PickedFile; stage: "upload" | "check" | "import"; reason: string; path: string | null };

export type UploadEvent =
  | { type: "pick"; file: PickedFile }
  | { type: "reset" }
  | { type: "start"; ticket: number }
  | { type: "signed"; ticket: number }
  | { type: "progress"; ticket: number; sent: number }
  | { type: "uploaded"; ticket: number; path: string }
  | { type: "check"; ticket: number }
  | { type: "checked"; ticket: number; summary: string }
  | { type: "import"; ticket: number }
  | { type: "imported"; ticket: number; runId: string }
  | { type: "failed"; ticket: number; stage: "upload" | "check" | "import"; reason: string }
  | { type: "retry"; ticket: number }
  | { type: "cancel" };

export const initialUpload: UploadState = { kind: "idle" };

export const canPick = (s: UploadState): boolean => s.kind !== "uploading" && s.kind !== "checking" && s.kind !== "importing";
/** A file is checked (dry run) once it is uploaded, and again after a change of mind; it is imported only after a check. */
export const canCheck = (s: UploadState): boolean => s.kind === "uploaded" || s.kind === "checked";
export const canImport = (s: UploadState): boolean => s.kind === "checked";
export const canCancelUpload = (s: UploadState): boolean => s.kind === "uploading";
export const canRetry = (s: UploadState): boolean => s.kind === "failed";

export function uploadStep(s: UploadState, e: UploadEvent): UploadState {
  switch (e.type) {
    case "pick":
      return canPick(s) ? { kind: "picked", file: e.file } : s;
    case "reset":
      return canPick(s) ? initialUpload : s;
    case "start":
      return s.kind === "picked" ? { kind: "uploading", file: s.file, stage: "signing", ticket: e.ticket, sent: 0 } : s;
    case "signed":
      return s.kind === "uploading" && s.ticket === e.ticket ? { ...s, stage: "sending", sent: 0 } : s;
    case "progress":
      return s.kind === "uploading" && s.ticket === e.ticket ? { ...s, sent: Math.max(0, Math.min(e.sent, s.file.size)) } : s;
    case "uploaded":
      return s.kind === "uploading" && s.ticket === e.ticket ? { kind: "uploaded", file: s.file, path: e.path } : s;
    case "check":
      return s.kind === "uploaded" || s.kind === "checked" ? { kind: "checking", file: s.file, path: s.path, ticket: e.ticket } : s;
    case "checked":
      return s.kind === "checking" && s.ticket === e.ticket ? { kind: "checked", file: s.file, path: s.path, summary: e.summary } : s;
    case "import":
      return s.kind === "checked" ? { kind: "importing", file: s.file, path: s.path, ticket: e.ticket } : s;
    case "imported":
      return s.kind === "importing" && s.ticket === e.ticket ? { kind: "imported", file: s.file, runId: e.runId } : s;
    case "failed":
      if ((s.kind === "uploading" || s.kind === "checking" || s.kind === "importing") && s.ticket === e.ticket) return { kind: "failed", file: s.file, stage: e.stage, reason: e.reason, path: s.kind === "uploading" ? null : s.path };
      return s;
    case "retry":
      if (s.kind !== "failed") return s;
      if (s.path !== null) return s.stage === "check" ? { kind: "checking", file: s.file, path: s.path, ticket: e.ticket } : { kind: "importing", file: s.file, path: s.path, ticket: e.ticket };
      return { kind: "uploading", file: s.file, stage: "signing", ticket: e.ticket, sent: 0 };
    case "cancel":
      // The component aborts the request; the ticket no longer matches, so any late answer is dropped, and the file stays picked.
      return s.kind === "uploading" ? { kind: "picked", file: s.file } : s;
  }
}
