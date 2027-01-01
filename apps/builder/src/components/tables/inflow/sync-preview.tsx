"use client";

import * as React from "react";
import { EyeIcon } from "lucide-react";
import type { ColumnDTO, InflowSync, InflowSyncInput } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Textarea } from "@wb/ui/components/textarea";
import { parseSample, previewRequest } from "@wb/core/inflow-import/preview";
import { PreviewResult, usePreview } from "@wb/core/inflow-import/preview-view";
import { describeError } from "@/lib/errors";
import { eyebrowClass } from "@wb/ui/lib/typography";

const describeText = (e: unknown): string => describeError(e).title;

/**
 * Dry-run preview of a saved sync: fetches the first page of the source and maps it, nothing is stored. It uses the editor's
 * valid unsaved changes as `overrides`, so a mapping can be checked before it is saved. A webhook sync has nothing to fetch, so it
 * is previewed with sample records pasted here.
 */
export function SyncPreview({
  sync,
  columns,
  overrides,
  overridesState,
}: {
  sync: InflowSync;
  columns: ColumnDTO[];
  overrides: Partial<InflowSyncInput>;
  overridesState: "saved" | "unsaved" | "invalid";
}) {
  const { state, run } = usePreview(sync.id, describeText);
  const isWebhook = sync.trigger === "webhook";
  const [sampleText, setSampleText] = React.useState("");
  const sample = isWebhook ? parseSample(sampleText) : null;
  const usedOverrides = overridesState === "unsaved" ? overrides : {};
  // The saved sync itself is part of the key (it has no version number): a saved change makes an old preview stale.
  const key = JSON.stringify([sync, usedOverrides, sample && sample.ok ? sample.sample : null]);
  const stale = state.status === "done" && state.sentKey !== key;

  function go() {
    if (isWebhook && !(sample && sample.ok)) return;
    const req = previewRequest({ overrides: usedOverrides });
    if (sample && sample.ok) req.sample = sample.sample;
    void run(req, key);
  }

  return (
    <div className="space-y-2" data-testid="sync-preview">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className={eyebrowClass}>Preview</h4>
        <Button type="button" size="sm" variant="outline" disabled={state.status === "loading" || (isWebhook && !(sample && sample.ok))} onClick={go}>
          <EyeIcon /> Preview (dry run)
        </Button>
        <span className="text-xs text-muted-foreground">
          {overridesState === "unsaved" ? "Uses your unsaved changes." : overridesState === "invalid" ? "Your unsaved changes are not valid yet, so the saved sync is previewed." : "Uses the saved sync."}
        </span>
      </div>
      {isWebhook && (
        <div className="space-y-1">
          <label htmlFor={`sample-${sync.id}`} className="text-xs text-muted-foreground">
            A webhook sync receives records instead of fetching them. Paste sample records (one JSON object or a list) to see how they would map.
          </label>
          <Textarea id={`sample-${sync.id}`} aria-label="Sample records" rows={4} className="font-mono text-xs" value={sampleText} onChange={(e) => setSampleText(e.target.value)} />
          {sampleText.trim() !== "" && sample && !sample.ok && <p className="text-xs text-destructive">{sample.error}</p>}
        </div>
      )}
      {state.status === "loading" && <p className="text-xs text-muted-foreground">Reading a sample and mapping it…</p>}
      {state.status === "error" && (
        <p role="alert" data-testid="preview-error" className="text-xs text-destructive">
          {state.message}
        </p>
      )}
      {state.status === "done" && (
        <>
          {stale && <p className="text-xs text-warning-foreground">The sync changed since this preview. Preview again to see the current mapping.</p>}
          <PreviewResult dto={state.dto} columns={columns} />
        </>
      )}
    </div>
  );
}
