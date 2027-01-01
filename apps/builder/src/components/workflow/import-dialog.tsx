"use client";

import * as React from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import type { WorkflowDTO } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { MAX_IMPORT_BYTES, parseImportText } from "./workflow-file";

/** Files above this are not echoed into the textarea. */
const ECHO_LIMIT = 256 * 1024;

/** What `POST workspaces/:ws/workflows/import` answers: the new workflow and what the author still has to fix. */
export interface ImportResult {
  workflow: WorkflowDTO;
  maskedPaths: string[];
  unresolved: string[];
  foreignIds: string[];
  dropped: string[];
}

/** Pick a `.workflow.json` file (or paste its text); the import makes a new workflow with a draft v1 and lists what is left to fill in. */
export function ImportWorkflowDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const platform = usePlatform();
  const { wsId, base } = useWorkspace();
  const queryClient = useQueryClient();
  const [text, setText] = React.useState("");
  const [key, setKey] = React.useState("");
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [keyError, setKeyError] = React.useState<string | null>(null);
  const [issues, setIssues] = React.useState<{ path: string; message: string }[]>([]);
  /** Key and Name follow the file until the author edits them. */
  const touched = React.useRef({ key: false, name: false });
  const [result, setResult] = React.useState<ImportResult | null>(null);
  /** Set when a file is too big to echo into the textarea: its name and size are shown instead. */
  const [fileNote, setFileNote] = React.useState<string | null>(null);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const closed = React.useRef(false);

  const reset = () => {
    setText("");
    setKey("");
    setName("");
    setError(null);
    setKeyError(null);
    setIssues([]);
    touched.current = { key: false, name: false };
    setResult(null);
    setFileNote(null);
    if (fileInput.current) fileInput.current.value = "";
  };
  const seed = (p: { key: string; name: string }) => {
    if (!touched.current.key) setKey(p.key);
    if (!touched.current.name) setName(p.name);
  };
  /** Parsed once per change of the text; the file size, not a re-measure, is used for a loaded file. */
  const parsed = React.useMemo(() => (text.trim() ? parseImportText(text) : null), [text]);

  React.useEffect(() => {
    if (parsed?.ok) seed(parsed);
  }, [parsed]);

  const load = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setFileNote(null);
    if (file.size > MAX_IMPORT_BYTES) {
      setText("");
      setError("This file is larger than 5 MB.");
      return;
    }
    touched.current = { key: false, name: false };
    let t: string;
    try {
      t = await file.text();
    } catch {
      setText("");
      setError("This file could not be read. Pick it again or paste its text.");
      return;
    }
    if (closed.current) return;
    // a big file is kept out of the textarea (it would re-render and re-parse on every keystroke)
    if (file.size > ECHO_LIMIT) setFileNote(`${file.name} (${Math.round(file.size / 1024)} KB)`);
    setText(t);
  };

  const run = useMutation({
    mutationFn: (body: { document: Record<string, unknown>; key?: string; name?: string }) => platform.post<ImportResult>(`/v1/workspaces/${wsId}/workflows/import`, body),
    onSuccess: async (r) => {
      await queryClient.invalidateQueries({ queryKey: qk.workflows(wsId) });
      toast.success("Workflow imported");
      // the dialog may have been closed meanwhile (not while pending, but never show an old result on the next open)
      if (!closed.current) setResult(r);
    },
    onError: (e) => {
      if (asPlatformError(e)?.code === "duplicate_key") return setKeyError("A workflow with this key already exists. Change the key.");
      const d = describeError(e);
      setError(d.title);
      setIssues((d.issues ?? []).slice(0, 5));
    },
  });

  React.useEffect(() => {
    if (open) closed.current = false;
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o && run.isPending) return; // the import is running; closing now would orphan its result
        closed.current = !o;
        onOpenChange(o);
        if (!o) reset();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        {result ? (
          <ImportResultView result={result} base={base} onClose={() => onOpenChange(false)} />
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!parsed?.ok) return;
              setError(null);
              setKeyError(null);
              setIssues([]);
              run.mutate({ document: parsed.document, ...(key.trim() ? { key: key.trim() } : {}), ...(name.trim() ? { name: name.trim() } : {}) });
            }}
            className="space-y-4"
          >
            <DialogHeader>
              <DialogTitle>Import workflow</DialogTitle>
              <DialogDescription>Creates a new workflow with a draft v1 from an exported file. Secrets are never in the file.</DialogDescription>
            </DialogHeader>
            <Field label="File" htmlFor="wf-import-file">
              <Input id="wf-import-file" ref={fileInput} type="file" accept=".json,application/json" onChange={(e) => void load(e.target.files?.[0])} />
            </Field>
            <Field label="Or paste the file’s text" htmlFor="wf-import-text">
              <Textarea
                id="wf-import-text"
                rows={4}
                className="font-mono text-xs"
                value={fileNote ? "" : text}
                placeholder={fileNote ? `Loaded ${fileNote}. Type here to paste text instead.` : undefined}
                onChange={(e) => {
                  setFileNote(null);
                  setText(e.target.value);
                  setError(null);
                }}
              />
            </Field>
            {parsed && !parsed.ok && <p role="alert" className="text-sm text-destructive">{parsed.error}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Key" htmlFor="wf-import-key" error={keyError}>
                <Input
                  id="wf-import-key"
                  value={key}
                  onChange={(e) => {
                    touched.current.key = true;
                    setKey(e.target.value);
                    setKeyError(null);
                  }}
                />
              </Field>
              <Field label="Name" htmlFor="wf-import-name">
                <Input
                  id="wf-import-name"
                  value={name}
                  onChange={(e) => {
                    touched.current.name = true;
                    setName(e.target.value);
                  }}
                />
              </Field>
            </div>
            {error && (
              <div role="alert" className="text-sm text-destructive">
                <p>{error}</p>
                {issues.length > 0 && (
                  <ul className="mt-1 list-disc pl-5 font-mono text-xs">
                    {issues.map((i) => (
                      <li key={`${i.path}:${i.message}`} className="break-all">
                        {i.path ? `${i.path}: ` : ""}
                        {i.message}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={run.isPending} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={run.isPending || !parsed?.ok}>
                {run.isPending && <Loader2Icon className="animate-spin" />}
                Import
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ReportList({ title, items, hint }: { title: string; items: string[]; hint: string }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h3 className={sectionTitleClass}>
        {title} ({items.length})
      </h3>
      <p className="text-xs text-muted-foreground">{hint}</p>
      <ul className="mt-1 max-h-32 overflow-y-auto rounded-md border bg-muted/30 p-2 font-mono text-xs">
        {items.map((i) => (
          <li key={i} className="break-all">
            {i}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What an import (or a template use) left for the author to fix, with the way on to the new workflow. */
export function ImportResultView({ result, base, onClose, verb = "Imported" }: { result: ImportResult; base: string; onClose: () => void; verb?: string }) {
  const attention = result.maskedPaths.length + result.unresolved.length + result.foreignIds.length + result.dropped.length;
  return (
    <div className="space-y-4" data-testid="import-result">
      <DialogHeader>
        <DialogTitle>
          {verb} “{result.workflow.name}”
        </DialogTitle>
        <DialogDescription>{attention === 0 ? "A draft v1 is ready to open." : "A draft v1 is ready. These need your attention; check the draft in the builder before publishing."}</DialogDescription>
      </DialogHeader>
      <ReportList title="Masked values to fill in" items={result.maskedPaths} hint="Secrets and tokens are not exported. Emitters that hold one come in switched off." />
      <ReportList title="Not found in this workspace" items={result.unresolved} hint="Functions and tables are matched by key; pick or create them, then re-select them in the builder." />
      <ReportList title="Left out" items={result.dropped} hint="Forms and roles that do not exist in this workspace were removed; add them and select them again." />
      <ReportList title="Ids from the source workspace" items={result.foreignIds} hint="Ids inside free-form settings do not carry over; replace them." />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button asChild>
          <Link href={`${base}/workflows/${result.workflow.id}`} autoFocus>
            Open workflow
          </Link>
        </Button>
      </DialogFooter>
    </div>
  );
}
