// What the CSV panel says, by who reads it: ops staff get plain words, the builder keeps the technical lines. Pure.
import { CSV_MAX_BYTES, sizeText, STORAGE_UPLOAD_HINT } from "./csv-preview.ts";
import { NOTHING_WRITTEN } from "./preview.ts";
import { runCountsText } from "./run-summary.ts";
import type { InflowRun } from "@wb/types";

export type PanelSurface = "builder" | "ops";

export type PanelWords = {
  intro: string;
  nothingWritten: string;
  /** The note when the check found nothing to add or update. */
  nothingNew: string;
  /** A check's counts as one line. */
  counts(r: Pick<InflowRun, "rowsInserted" | "rowsUpdated" | "rowsUnchanged" | "rowsFailed">): string;
  checked(counts: string): string;
};

const OPS_LIMIT_MB = CSV_MAX_BYTES / 1024 / 1024;

/** A check that would add and update nothing, with nothing refused: the file has nothing new. Failed rows are not "nothing new". */
export const nothingNewToAdd = (r: Pick<InflowRun, "rowsInserted" | "rowsUpdated" | "rowsFailed">): boolean => r.rowsInserted === 0 && r.rowsUpdated === 0 && r.rowsFailed === 0;

export function panelWords(surface: PanelSurface): PanelWords {
  if (surface === "ops") {
    return {
      intro: `Pick a file to see its first rows. Nothing is saved until you press Import. Files up to ${OPS_LIMIT_MB} MB. Files over 50 MB may not upload on some setups.`,
      nothingWritten: "Nothing was saved. Check the file, then press Import to add these rows.",
      nothingNew: "Nothing was saved. This file has nothing new to add.",
      counts: (r) => `Would add ${r.rowsInserted}, update ${r.rowsUpdated}, leave ${r.rowsUnchanged} unchanged, ${r.rowsFailed} failed`,
      checked: (counts) => `Check finished, nothing was saved. ${counts}.`,
    };
  }
  return {
    intro: `Pick a file to see its first rows. Nothing leaves your browser until you upload it, and nothing is written to the table until you import it. Up to ${sizeText(CSV_MAX_BYTES)}; large files are imported in chunks of 5,000 rows. ${STORAGE_UPLOAD_HINT}`,
    nothingWritten: NOTHING_WRITTEN,
    nothingNew: NOTHING_WRITTEN,
    counts: runCountsText,
    checked: (counts) => `Checked, nothing was written: ${counts}.`,
  };
}
