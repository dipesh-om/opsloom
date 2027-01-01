"use client";

import * as React from "react";
import { UploadIcon } from "lucide-react";
import type { ColumnDTO, InflowRun, InflowRunDetailDTO, InflowSync, SignedUploadDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { nativeSelectClass } from "@wb/ui/lib/native-select";
import { eyebrowClass } from "@wb/ui/lib/typography";
import { usePlatform } from "../platform/react.tsx";
import { checkCsvFile, csvImportRequest, csvUploadRequest, readCsvHead, sizeText, uploadFailureText, type CsvHead, type Delimiter } from "./csv-preview.ts";
import { failureText } from "./failure-text.ts";
import { canCancelUpload, canCheck, canImport, canPick, canRetry, initialUpload, uploadStep } from "./import-steps.ts";
import { pollRun } from "./poll-run.ts";
import { previewRequest } from "./preview.ts";
import { PreviewResult, usePreview } from "./preview-view.tsx";
import { runOutcome } from "./run-summary.ts";
import { nothingNewToAdd, panelWords, type PanelSurface } from "./panel-words.ts";
import { uploadSignedWithProgress } from "./upload-progress.ts";

const MAX_PROBLEMS = 5;

export const APPROVAL_NOTE = "A builder user must approve this import before it runs.";

const DELIMITER_CHOICES: { value: "" | Delimiter; label: string }[] = [
  { value: "", label: "Detect from the header" },
  { value: ",", label: "Comma" },
  { value: ";", label: "Semicolon" },
  { value: "\t", label: "Tab" },
  { value: "|", label: "Pipe" },
];

/**
 * CSV import for a sync on a CSV connection, shared by the builder and the ops app: pick a file (its first rows are read in the
 * browser, a slice only, so a huge file never sits in memory), upload it with a service-signed URL (`POST /v1/inflow/csv/upload-url`
 * -> a signed GCS POST policy form; the browser never gets direct Storage access), look at the server's mapped preview of the
 * uploaded file, check it (`POST /v1/inflow/syncs/:id/csv` with `dryRun`: the whole file is read and counted, nothing is written),
 * then import (the same route; the server imports it in 5k-row chunks). `onRun` gets the run of a check or an import.
 *
 * The signed URL and token exist only inside `upload()`: never in state, the query cache, the DOM, a log or an error message, and
 * used once. The file's contents are never logged or stored beyond the preview. The size and type checks here are a UX aid; the
 * server enforces its own. The upload shows byte progress, and Cancel aborts the request and keeps the file picked.
 */
export function CsvImportPanel({
  sync,
  columns,
  onRun,
  surface = "builder",
}: {
  sync: Pick<InflowSync, "id" | "name" | "requireApproval">;
  columns: ColumnDTO[];
  onRun?: (run: InflowRun, kind: "check" | "import") => void;
  /** Who reads it: ops staff get plain words, the builder keeps the technical lines. */
  surface?: PanelSurface;
}) {
  const platform = usePlatform();
  const words = panelWords(surface);
  const [state, dispatch] = React.useReducer(uploadStep, initialUpload);
  const stateRef = React.useRef(state);
  React.useEffect(() => {
    stateRef.current = state;
  });
  const ticket = React.useRef(0);
  const nextTicket = () => ++ticket.current;
  const abort = React.useRef<AbortController | null>(null);
  const file = React.useRef<File | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);
  /** The first rows the check refused, as text (`row: reason`). */
  const [problems, setProblems] = React.useState<string[]>([]);
  const [delimiter, setDelimiter] = React.useState<"" | Delimiter>("");
  /** The last check would add and update nothing: the note says so instead of inviting an import. */
  const [nothingNew, setNothingNew] = React.useState(false);
  const [hasHeader, setHasHeader] = React.useState(true);
  const [head, setHead] = React.useState<CsvHead | null>(null);
  const headTicket = React.useRef(0);
  const preview = usePreview(sync.id);
  // Whatever is still in flight when the panel goes must not land.
  React.useEffect(
    () => () => {
      ticket.current += 1;
      headTicket.current += 1;
      abort.current?.abort();
    },
    [],
  );

  const readHead = React.useCallback(async (f: File, d: "" | Delimiter, header: boolean) => {
    const mine = ++headTicket.current;
    try {
      const h = await readCsvHead(f, { delimiter: d === "" ? undefined : d, hasHeader: header });
      if (headTicket.current === mine) setHead(h);
    } catch {
      if (headTicket.current === mine) {
        setHead(null);
        setProblem("The file could not be read.");
      }
    }
  }, []);

  function pick(f: File | undefined) {
    if (!f || !canPick(stateRef.current)) return;
    setProblem(null);
    const check = checkCsvFile({ name: f.name, size: f.size, type: f.type });
    if (!check.ok) {
      setProblem(check.reason);
      return;
    }
    file.current = f;
    setProblems([]);
    preview.reset();
    setHead(null);
    dispatch({ type: "pick", file: { name: f.name, size: f.size } });
    void readHead(f, delimiter, hasHeader);
  }

  async function upload(t: number) {
    const f = file.current;
    if (!f) return;
    try {
      const signed = await platform.post<SignedUploadDTO>("/v1/inflow/csv/upload-url", csvUploadRequest(sync.id, { name: f.name, size: f.size }));
      if (t !== ticket.current) return;
      dispatch({ type: "signed", ticket: t });
      const ctl = new AbortController();
      abort.current = ctl;
      try {
        await uploadSignedWithProgress(signed, f, { signal: ctl.signal, onProgress: (sent) => dispatch({ type: "progress", ticket: t, sent }) });
      } catch (error) {
        if (t === ticket.current) dispatch({ type: "failed", ticket: t, stage: "upload", reason: uploadFailureText(error, f.size) });
        return;
      }
      if (t !== ticket.current) return;
      dispatch({ type: "uploaded", ticket: t, path: signed.path });
      // The server's mapped preview of the uploaded file: nothing is written.
      void preview.run(previewRequest({ csvPath: signed.path }), signed.path);
    } catch (e) {
      if (t === ticket.current) dispatch({ type: "failed", ticket: t, stage: "upload", reason: failureText(e) });
    }
  }

  async function startRun(t: number, path: string, kind: "check" | "import") {
    try {
      const run = await platform.post<InflowRun>(
        `/v1/inflow/syncs/${sync.id}/csv`,
        csvImportRequest(path, { delimiter: delimiter === "" ? undefined : delimiter, hasHeader, dryRun: kind === "check" }),
      );
      if (t !== ticket.current) return;
      if (kind === "import") {
        dispatch({ type: "imported", ticket: t, runId: run.id });
        onRun?.(run, kind);
        return;
      }
      // a check answers when it is queued: its counts exist when the run has finished
      const done = await pollRun(() => platform.get<InflowRunDetailDTO>(`/v1/inflow/runs/${run.id}`), {
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        current: () => t === ticket.current,
      });
      if (done === null || t !== ticket.current) return;
      setProblems(done.errors.slice(0, MAX_PROBLEMS).map((e) => `${e.rowRef ?? "-"}: ${e.reason}`));
      if (done.run.status === "failed" || done.run.status === "cancelled") dispatch({ type: "failed", ticket: t, stage: "check", reason: runOutcome(done.run) });
      else if (done.run.status === "succeeded" || done.run.status === "partial") {
        setNothingNew(nothingNewToAdd(done.run));
        dispatch({ type: "checked", ticket: t, summary: words.counts(done.run) });
      }
      else dispatch({ type: "failed", ticket: t, stage: "check", reason: "The check is taking longer than expected. Try again in a moment." });
      onRun?.(done.run, kind);
    } catch (e) {
      if (t === ticket.current) dispatch({ type: "failed", ticket: t, stage: kind, reason: failureText(e) });
    }
  }

  const start = () => {
    if (stateRef.current.kind !== "picked") return;
    const t = nextTicket();
    dispatch({ type: "start", ticket: t });
    void upload(t);
  };
  const doCheck = () => {
    const s = stateRef.current;
    if (s.kind !== "uploaded" && s.kind !== "checked") return;
    const t = nextTicket();
    dispatch({ type: "check", ticket: t });
    void startRun(t, s.path, "check");
  };
  const doImport = () => {
    const s = stateRef.current;
    if (s.kind !== "checked") return;
    const t = nextTicket();
    dispatch({ type: "import", ticket: t });
    void startRun(t, s.path, "import");
  };
  const retry = () => {
    const s = stateRef.current;
    if (s.kind !== "failed") return;
    const t = nextTicket();
    dispatch({ type: "retry", ticket: t });
    if (s.path !== null) void startRun(t, s.path, s.stage === "check" ? "check" : "import");
    else void upload(t);
  };
  const cancel = () => {
    ticket.current += 1; // anything that still answers is dropped
    abort.current?.abort();
    dispatch({ type: "cancel" });
  };
  const reset = () => {
    file.current = null;
    setHead(null);
    setProblem(null);
    setProblems([]);
    setNothingNew(false);
    preview.reset();
    dispatch({ type: "reset" });
  };

  const busy = state.kind === "uploading" || state.kind === "checking" || state.kind === "importing";
  // The server's mapped preview of the uploaded file uses its own detection and a header row, and the import uses these two
  // choices: once a file is uploaded they are locked, so the import cannot differ from what was previewed.
  // INTERFACE GAP: SyncPreviewRequest has no delimiter/hasHeader for `csvPath`; until it has, the preview cannot honour them.
  const optionsLocked = busy || state.kind === "uploaded" || state.kind === "checked" || state.kind === "imported" || (state.kind === "failed" && state.path !== null);
  return (
    <div className="space-y-3" data-testid="csv-import">
      <h4 className={eyebrowClass}>Import a CSV file</h4>
      <p data-testid="csv-setup-name" className="text-xs text-muted-foreground">
        Using: {sync.name}
      </p>
      <p className="text-xs text-muted-foreground">{words.intro}</p>
      <div className="flex flex-wrap items-center gap-3">
        <input
          type="file"
          aria-label="CSV file"
          accept=".csv,.tsv,.txt,text/csv"
          disabled={!canPick(state)}
          className="w-full max-w-full min-w-0 sm:w-auto text-xs text-transparent pointer-coarse:h-11 file:mr-2 file:text-foreground file:rounded-md file:border file:bg-background file:px-2 file:py-1 file:text-xs pointer-coarse:file:py-2.5"
          onChange={(e) => {
            pick(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        <label className="flex items-center gap-1.5 text-xs pointer-coarse:min-h-11">
          Separator
          <select
            aria-label="Separator"
            className={`${nativeSelectClass} pointer-coarse:h-11`}
            value={delimiter}
            disabled={optionsLocked}
            onChange={(e) => {
              const d = e.target.value as "" | Delimiter;
              setDelimiter(d);
              if (file.current) void readHead(file.current, d, hasHeader);
            }}
          >
            {DELIMITER_CHOICES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-xs pointer-coarse:min-h-11">
          <Checkbox
            checked={hasHeader}
            disabled={optionsLocked}
            onCheckedChange={(v) => {
              setHasHeader(v === true);
              if (file.current) void readHead(file.current, delimiter, v === true);
            }}
          />
          First row is a header
        </label>
        {optionsLocked && <span className="text-xs text-muted-foreground">Locked once uploaded, so the import matches the preview.</span>}
      </div>
      {problem && (
        <p role="alert" data-testid="csv-problem" className="text-xs text-destructive">
          {problem}
        </p>
      )}

      {state.kind !== "idle" && (
        <div className="space-y-2">
          <p className="text-xs">
            <span className="font-medium" data-testid="csv-file-name">
              {state.file.name}
            </span>{" "}
            <span className="text-muted-foreground">({sizeText(state.file.size)})</span>
          </p>
          {head && <HeadTable head={head} />}
          <div className="flex flex-wrap items-center gap-2">
            <span role="status" data-testid="csv-state" className="text-xs text-muted-foreground">
              {state.kind === "picked" && "Ready to upload."}
              {state.kind === "uploading" && (state.stage === "signing" ? "Preparing the upload…" : "Uploading…")}
              {state.kind === "uploading" && state.stage === "sending" && (
                <span aria-hidden="true"> {state.file.size > 0 ? Math.round((state.sent / state.file.size) * 100) : 0}% of {sizeText(state.file.size)}</span>
              )}
              {state.kind === "uploaded" && "Uploaded. Look at the mapped preview below, then check the file."}
              {state.kind === "checking" && "Checking the whole file…"}
              {state.kind === "checked" && words.checked(state.summary)}
              {state.kind === "importing" && "Starting the import…"}
              {state.kind === "imported" && "Import started."}
              {state.kind === "failed" && `${state.stage === "upload" ? "Upload failed" : state.stage === "check" ? "Check refused" : "Import refused"}: ${state.reason}`}
            </span>
            {state.kind === "uploading" && (
              <progress aria-label="Upload progress" className="h-1.5 w-32" {...(state.stage === "sending" ? { value: state.sent, max: state.file.size } : {})} />
            )}
            {state.kind === "picked" && (
              <Button type="button" size="sm" onClick={start}>
                <UploadIcon /> Upload file
              </Button>
            )}
            {canCancelUpload(state) && (
              <Button type="button" size="sm" variant="outline" onClick={cancel}>
                Cancel upload
              </Button>
            )}
            {canCheck(state) && (
              <Button type="button" size="sm" variant={state.kind === "checked" ? "outline" : "default"} onClick={doCheck}>
                {state.kind === "checked" ? "Check again" : "Check file"}
              </Button>
            )}
            {canImport(state) && !sync.requireApproval && (
              <Button type="button" size="sm" onClick={doImport}>
                Import
              </Button>
            )}
            {canRetry(state) && (
              <Button type="button" size="sm" variant="outline" onClick={retry}>
                {state.kind === "failed" && state.stage === "import" ? "Retry import" : state.kind === "failed" && state.stage === "check" ? "Retry check" : "Retry upload"}
              </Button>
            )}
            {(state.kind === "picked" || state.kind === "failed" || state.kind === "uploaded" || state.kind === "checked" || state.kind === "imported") && (
              <Button type="button" size="sm" variant="ghost" onClick={reset}>
                {state.kind === "imported" ? "Import another file" : "Choose another file"}
              </Button>
            )}
          </div>
          {(state.kind === "uploaded" || state.kind === "checking" || state.kind === "checked" || state.kind === "importing") && (
            <>
              {state.kind === "checked" && sync.requireApproval && (
                <p role="status" data-testid="csv-approval-note" className="text-xs text-muted-foreground">
                  {APPROVAL_NOTE}
                </p>
              )}
              {state.kind === "checked" && problems.length > 0 && (
                <ul data-testid="csv-check-problems" className="space-y-0.5 text-xs text-destructive">
                  {problems.map((p, i) => (
                    <li key={i}>{p}</li>
                  ))}
                </ul>
              )}
              {preview.state.status === "loading" && <p className="text-xs text-muted-foreground">Mapping the first rows of the uploaded file…</p>}
              {preview.state.status === "error" && (
                <p role="alert" data-testid="preview-error" className="text-xs text-destructive">
                  The mapped preview failed: {preview.state.message}. You can still check the file.
                </p>
              )}
              {preview.state.status === "done" && <PreviewResult dto={preview.state.dto} columns={columns} note={state.kind === "checked" && nothingNew ? words.nothingNew : words.nothingWritten} />}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The first rows of the picked file as read in the browser. Cells are escaped text. */
function HeadTable({ head }: { head: CsvHead }) {
  if (head.headers.length === 0) return <p className="text-xs text-muted-foreground">The file has no rows.</p>;
  return (
    <div className="space-y-1">
      <div className="overflow-x-auto rounded-md border">
        <table data-testid="csv-head" className="w-full text-left text-xs">
          <thead className="bg-muted/50">
            <tr>
              {head.headers.map((h, i) => (
                <th key={i} scope="col" className="px-2 py-1 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {head.rows.map((r, i) => (
              <tr key={i} data-testid="csv-head-row" className={head.badRows.includes(i) ? "bg-warning-subtle" : undefined}>
                {r.map((c, j) => (
                  <td key={j} className="max-w-56 truncate px-2 py-1" title={c}>
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        {head.truncated ? `First ${head.rows.length} rows` : head.rows.length === 1 ? "1 row" : `${head.rows.length} rows`}, separated by {head.delimiter === "\t" ? "tabs" : `"${head.delimiter}"`}.
        {head.badRows.length > 0 && " Highlighted rows have a different number of fields than the header; the import reports them as errors."}
      </p>
      {head.warnings.map((w) => (
        <p key={w} className="text-xs text-warning-foreground">
          {w}
        </p>
      ))}
    </div>
  );
}
