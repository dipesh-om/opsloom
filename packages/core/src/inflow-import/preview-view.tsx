"use client";

import * as React from "react";
import type { ColumnDTO, SyncPreviewDTO, SyncPreviewRequest } from "@wb/types";
import { usePlatform } from "../platform/react.tsx";
import { failureText } from "./failure-text.ts";
import { cellText, matchText, NOTHING_WRITTEN, previewColumns, previewSummary } from "./preview.ts";

type State = { status: "idle" } | { status: "loading" } | { status: "done"; dto: SyncPreviewDTO; sentKey: string } | { status: "error"; message: string };

/**
 * Runs `POST /v1/inflow/syncs/:id/preview` (manage_inflow). It writes nothing. Only the newest request may answer: an older,
 * slower one is dropped (ticket), and so is one that lands after the panel is gone.
 */
export function usePreview(syncId: string, describe: (e: unknown) => string = failureText) {
  const platform = usePlatform();
  const [state, setState] = React.useState<State>({ status: "idle" });
  const ticket = React.useRef(0);
  React.useEffect(() => () => void (ticket.current += 1), []);
  const run = React.useCallback(
    async (req: SyncPreviewRequest, sentKey: string) => {
      const mine = ++ticket.current;
      setState({ status: "loading" });
      try {
        const dto = await platform.post<SyncPreviewDTO>(`/v1/inflow/syncs/${syncId}/preview`, req);
        if (ticket.current === mine) setState({ status: "done", dto, sentKey });
      } catch (e) {
        if (ticket.current === mine) setState({ status: "error", message: describe(e) });
      }
    },
    [platform, syncId, describe],
  );
  const reset = React.useCallback(() => {
    ticket.current += 1;
    setState({ status: "idle" });
  }, []);
  return { state, run, reset };
}

/** The mapped rows the server would write, as a table. Values are escaped text; a cell the mapping could not fill shows why. */
export function PreviewResult({ dto, columns, note = NOTHING_WRITTEN }: { dto: SyncPreviewDTO; columns: ColumnDTO[]; note?: string }) {
  const cols = previewColumns(dto, columns);
  const sum = previewSummary(dto);
  return (
    <div data-testid="preview-result" className="space-y-2">
      <p data-testid="preview-note" className="rounded-md border border-sky-500/40 bg-sky-50 px-2 py-1.5 text-xs text-sky-900 dark:bg-sky-950/40 dark:text-sky-200">
        {note}
      </p>
      <p data-testid="preview-summary" className="text-xs text-muted-foreground">
        {sum.rows === 0
          ? "The source returned no records to map."
          : `${sum.rows === 1 ? "1 record" : `${sum.rows} records`} mapped (first 20 at most): ${sum.ok} clean, ${sum.withErrors} with problems, ${sum.skipped} skipped by the filter.`}
      </p>
      {sum.rows > 0 && (
        <div className="overflow-x-auto rounded-md border">
          <table data-testid="preview-table" className="w-full text-left text-xs">
            <thead className="bg-muted/50">
              <tr>
                <th scope="col" className="px-2 py-1 font-medium">
                  #
                </th>
                {cols.map((c) => (
                  <th key={c.key} scope="col" className="px-2 py-1 font-medium">
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {dto.rows.map((r, i) => (
                <tr key={i} data-testid="preview-row" data-skipped={r.skipped ? "true" : undefined} className={r.skipped ? "text-muted-foreground line-through" : undefined}>
                  <td className="px-2 py-1 text-muted-foreground">{i + 1}</td>
                  {cols.map((c) => {
                    const err = r.errors[c.key];
                    const match = r.matches?.[c.key];
                    return (
                      <td key={c.key} data-error={err ? "true" : undefined} className={err ? "bg-red-50 px-2 py-1 text-red-900 dark:bg-red-950/40 dark:text-red-200" : "px-2 py-1"}>
                        <span>{match ? matchText(match) : cellText(r.values[c.key])}</span>
                        {err && (
                          <span data-testid="preview-cell-error" className="block text-[11px]">
                            {cellText(err)}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {dto.rows.some((r) => r.skipped) && <p className="text-xs text-muted-foreground">Struck-through rows are skipped by the sync&apos;s filter.</p>}
    </div>
  );
}
