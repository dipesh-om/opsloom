// The browser side of a CSV import: checks a picked file, reads only its first bytes for a look at the first rows, and builds
// the two request bodies. UX aids only: the server re-checks size, type and every row, and imports in 5k-row chunks. The
// whole file is never read into memory here, and its contents are never logged or stored.
import type { CsvImportRequest, CsvUploadUrlRequest } from "@wb/types";

/** The `inflow-imports` bucket limit (02 §3: 512 MiB). The server refuses more with `file_too_large`. */
export const CSV_MAX_BYTES = 512 * 1024 * 1024;
/** The first slice of the file that is read for the preview. */
export const HEAD_BYTES = 256 * 1024;
/** Data rows shown in the preview. */
export const PREVIEW_ROWS = 20;

export type Delimiter = "," | ";" | "\t" | "|";
const DELIMITERS: readonly Delimiter[] = [",", ";", "\t", "|"];

/** The delimiter that splits the header line into the most fields outside quotes; a comma on a tie or when none occurs. */
export function detectDelimiter(firstLine: string): Delimiter {
  const line = firstLine.replace(/^﻿/, "");
  const counts = new Map<Delimiter, number>(DELIMITERS.map((d) => [d, 0]));
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (DELIMITERS as readonly string[]).includes(ch)) counts.set(ch as Delimiter, (counts.get(ch as Delimiter) ?? 0) + 1);
  }
  let best: Delimiter = ",";
  for (const d of DELIMITERS) if ((counts.get(d) ?? 0) > (counts.get(best) ?? 0)) best = d;
  return best;
}

/** The server's header rules: trim, blank becomes `column_<n>`, duplicates get `_2`, `_3`. */
function normalizeHeaders(raw: string[]): string[] {
  const used = new Set<string>();
  const seen = new Map<string, number>();
  return raw.map((h, i) => {
    let base = h.replace(/^﻿/, "").trim();
    if (base === "") base = `column_${i + 1}`;
    let name = base;
    let n = seen.get(base) ?? 1;
    while (used.has(name)) {
      n += 1;
      name = `${base}_${n}`;
    }
    seen.set(base, n);
    used.add(name);
    return name;
  });
}

export type CsvHead = {
  headers: string[];
  rows: string[][];
  delimiter: Delimiter;
  /** There is more in the file than the rows shown. */
  truncated: boolean;
  warnings: string[];
  /** Indexes (into `rows`) of rows whose field count differs from the header's: the server reports those as row errors. */
  badRows: number[];
};

export type ParseOptions = { maxRows?: number; delimiter?: Delimiter; hasHeader?: boolean; /** `text` is only the start of a longer file. */ sliced?: boolean };

/**
 * Parses the first rows of a CSV text: a UTF-8 BOM is dropped; CRLF, LF and a lone CR end a record; quoted fields keep
 * delimiters, doubled quotes and line breaks; blank lines (and an empty last line) are not rows. A record cut off by the end of
 * a slice, or left open by a quote that never closes, is dropped, never guessed at.
 */
export function parseCsvHead(input: string, opts: ParseOptions = {}): CsvHead {
  const maxRows = opts.maxRows ?? PREVIEW_ROWS;
  const hasHeader = opts.hasHeader ?? true;
  const text = input.replace(/^﻿/, "");
  const firstLineEnd = (() => {
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') quoted = !quoted;
      else if (!quoted && (ch === "\n" || ch === "\r")) return i;
    }
    return text.length;
  })();
  const delimiter = opts.delimiter ?? detectDelimiter(text.slice(0, firstLineEnd));

  const records: string[][] = [];
  const need = maxRows + (hasHeader ? 1 : 0);
  let fields: string[] = [];
  let field = "";
  let quoted = false; // inside quotes now
  let wasQuoted = false; // this field started with a quote
  let overflow = false;
  let unterminated = false;
  let dropped = false;

  const endField = () => {
    fields.push(field);
    field = "";
    wasQuoted = false;
  };
  const endRecord = () => {
    endField();
    const blank = fields.length === 1 && fields[0] === "" && !wasQuotedRecord;
    if (!blank) records.push(fields);
    fields = [];
    wasQuotedRecord = false;
  };
  let wasQuotedRecord = false;

  for (let i = 0; i < text.length; i++) {
    if (records.length > need) {
      overflow = true;
      break;
    }
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "" && !wasQuoted) {
      quoted = true;
      wasQuoted = true;
      wasQuotedRecord = true;
    } else if (ch === delimiter) endField();
    else if (ch === "\n") endRecord();
    else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      endRecord();
    } else field += ch;
  }
  if (!overflow) {
    if (quoted) {
      unterminated = true;
      dropped = true;
    } else if (fields.length > 0 || field !== "" || wasQuoted) {
      // A last record with no line end: complete in a whole file, possibly cut off in a slice.
      if (opts.sliced) dropped = true;
      else endRecord();
    }
  }
  if (records.length > need) overflow = true;

  const warnings: string[] = [];
  if (unterminated && !opts.sliced) warnings.push("A quoted value is never closed, so the rows after it could not be read.");
  const kept = records.slice(0, need);
  const headerRecord = hasHeader ? kept[0] : kept[0]?.map((_, i) => `column_${i + 1}`);
  const headers = headerRecord ? (hasHeader ? normalizeHeaders(headerRecord) : headerRecord) : [];
  const rows = hasHeader ? kept.slice(1) : kept;
  const badRows: number[] = [];
  rows.forEach((r, i) => {
    if (r.length !== headers.length) badRows.push(i);
  });
  return { headers, rows, delimiter, truncated: overflow || dropped || opts.sliced === true, warnings, badRows };
}

/** Reads the head of a file (a slice, never the whole file) and parses it. */
export async function readCsvHead(file: Blob, opts: Omit<ParseOptions, "sliced"> = {}): Promise<CsvHead> {
  const buf = await file.slice(0, HEAD_BYTES).arrayBuffer();
  return parseCsvHead(new TextDecoder("utf-8").decode(buf), { ...opts, sliced: file.size > HEAD_BYTES });
}

const EXTENSIONS = [".csv", ".tsv", ".txt"];

export type FileCheck = { ok: true } | { ok: false; reason: string };

/** UX only. The extension decides (browsers report CSV as many MIME types or none); the server re-checks. */
export function checkCsvFile(f: { name: string; size: number; type?: string }): FileCheck {
  const name = f.name.toLowerCase();
  if (!EXTENSIONS.some((e) => name.endsWith(e))) return { ok: false, reason: "Pick a CSV file (.csv, .tsv or .txt with comma, semicolon, tab or pipe separated values)." };
  if (f.size <= 0) return { ok: false, reason: "The file is empty." };
  if (f.size > CSV_MAX_BYTES) return { ok: false, reason: "The file is larger than the 512 MiB limit." };
  return { ok: true };
}

/**
 * INTERFACE GAP: the effective upload cap is not exposed. E notes the self-hosted storage-api caps a single upload at 50 MiB
 * (`FILE_SIZE_LIMIT`) below the 512 MiB bucket limit, so the UI warns instead of refusing at 50 MiB; the 512 MiB client check
 * stays a UX aid until E confirms the stack's cap.
 */
export const STORAGE_UPLOAD_HINT = "Uploads over 50 MiB may be refused by storage on some setups.";

export const sizeText = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`);

const statusOf = (v: unknown): number => (typeof v === "number" || typeof v === "string" ? Number(v) : NaN);

/** What the person is told when a storage upload fails (a 400 from the signed POST is GCS EntityTooLarge): the status class and the size only. The error's message can hold the signed address. */
export function uploadFailureText(error: unknown, size: number): string {
  const e = (error ?? {}) as { statusCode?: unknown; status?: unknown };
  const codes = [statusOf(e.statusCode), statusOf(e.status)].filter(Number.isFinite);
  const of = ` (${sizeText(size)})`;
  if (codes.includes(413) || codes.includes(400)) return `The file${of} is larger than the storage limit.`;
  if (codes.includes(401) || codes.includes(403)) return `The upload address expired or was refused${of}. Try again to get a new one.`;
  return `The upload did not finish${of}. Check your connection and try again.`;
}

/** `POST /v1/inflow/csv/upload-url`: only the sync, the file's name and its size leave the browser. */
export const csvUploadRequest = (syncId: string, f: { name: string; size: number }): CsvUploadUrlRequest => ({ syncId, name: f.name, size: f.size });

/** `POST /v1/inflow/syncs/:id/csv`: the uploaded object's path, and only the options the person chose (`dryRun` is a check: nothing is written). */
export function csvImportRequest(path: string, o: { delimiter?: Delimiter; hasHeader?: boolean; dryRun?: boolean }): CsvImportRequest {
  const req: CsvImportRequest = { path };
  if (o.delimiter !== undefined) req.delimiter = o.delimiter;
  if (o.hasHeader !== undefined) req.hasHeader = o.hasHeader;
  if (o.dryRun === true) req.dryRun = true;
  return req;
}
