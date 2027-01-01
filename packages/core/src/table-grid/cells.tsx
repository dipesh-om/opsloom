"use client";

import * as React from "react";
import Link from "next/link";
import { CheckIcon, FileIcon } from "lucide-react";
import { COLUMN_TYPES, LocationValueSchema, locationMapUrl } from "@wb/types";
import type { CellValue, ColumnDTO, FileRef, LinkRef, RowDTO, SelectOption } from "@wb/types";
import { formatCurrency, formatDate, formatDateTime } from "../format";
import { ChoicePill } from "./choice-pill";
import { DRAFT_ROW_LABEL } from "./draft";
import { FilePreview } from "./image-preview";
import { StatusCellForTable, StatusPill } from "./status-cell";

// Read-only renderers for every column type (spec §3.2). The grid owns layout; a renderer returns the cell content
// only. Raw values come from `rawValue`, which is also what `data-value` carries (02-interfaces §11.3).

/** What the cells need besides the value: member names and where a linked row lives. */
export interface CellEnv {
  members: ReadonlyMap<string, string> | undefined;
  rowHref: (tableId: string, rowId: string) => string;
  /** The table being rendered; status cells read its workflow bindings. */
  tableId?: string;
  /** A read-only grid: status cells show the pill only, no Start/transition menu. */
  readOnly?: boolean;
  /** The ID cell is a link to the record (ops). Absent: plain text (the builder's data tab opens a row in its own panel). */
  idLinks?: boolean;
}

const CellEnvContext = React.createContext<CellEnv>({ members: undefined, rowHref: () => "#" });
export const CellEnvProvider = CellEnvContext.Provider;

/** System columns are not in `RowDTO.values`; their value is a field of the row itself. */
export function rawValue(col: ColumnDTO, row: RowDTO): unknown {
  switch (col.type) {
    case "auto_number":
      return row.rowNo;
    case "created_at":
      return row.createdAt;
    case "updated_at":
      return row.updatedAt;
    case "created_by":
      return row.createdBy;
    case "updated_by":
      return row.updatedBy;
    default:
      return row.values[col.key] ?? null;
  }
}

const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

const choiceOf = (col: ColumnDTO, value: string): SelectOption | undefined => col.options.choices?.find((c) => c.value === value);

function StatusEnvCell({ col, row }: { col: ColumnDTO; row: RowDTO }) {
  const { tableId, readOnly } = React.useContext(CellEnvContext);
  // Without a table id there is nothing to fetch: the pill alone.
  if (!tableId) return <StatusPill column={col} state={(row.values[col.key] as string | null | undefined) ?? null} />;
  return <StatusCellForTable tableId={tableId} row={row} column={col} readOnly={readOnly} />;
}

function MemberCell({ userId }: { userId: string }) {
  const { members } = React.useContext(CellEnvContext);
  const name = members?.get(userId);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium uppercase text-muted-foreground">
        {(name ?? "?").slice(0, 1)}
      </span>
      <span className="truncate">{name ?? userId.slice(0, 8)}</span>
    </span>
  );
}

/**
 * A link inside a cell must not also reach the cell: the cell opens its row on a click, and on a Ctrl, Cmd or middle click it
 * opens a new tab before it looks for a link, so the link would open a second page or tab as well.
 */
const stopAtCell = { onClick: (e: React.SyntheticEvent) => e.stopPropagation(), onAuxClick: (e: React.SyntheticEvent) => e.stopPropagation() };

/** The ID of a row: a link to the record where the grid says so (`idLinks`), else the plain display id. */
function IdCell({ row }: { row: RowDTO }) {
  const { idLinks, tableId, rowHref } = React.useContext(CellEnvContext);
  if (!idLinks || !tableId || row.displayId === DRAFT_ROW_LABEL) return <span className="truncate">{row.displayId}</span>;
  return (
    <Link href={rowHref(tableId, row.id)} className="truncate font-mono underline underline-offset-2 hover:text-primary" {...stopAtCell}>
      {row.displayId}
    </Link>
  );
}

function LinkCell({ col, value }: { col: ColumnDTO; value: LinkRef }) {
  const { rowHref } = React.useContext(CellEnvContext);
  const label = value.title || value.id.slice(0, 8);
  if (!col.linkTableId) return <span className="truncate">{label}</span>;
  return (
    <Link href={rowHref(col.linkTableId, value.id)} {...stopAtCell} className="max-w-full truncate rounded-sm border bg-muted/50 px-1.5 text-xs leading-5 hover:bg-accent hover:underline">
      {label}
    </Link>
  );
}

/**
 * A file in a file cell. Name only for now: downloads go through the server (Track N: clients never sign storage
 * URLs), via A's `GET /v1/tables/:id/rows/:rowId/files/download-url?column=&path=`, which does not exist yet. When it
 * does, pass `onDownload` (built with `usePlatform()`) and the chip becomes a button; nothing else changes.
 */
function FileChip({ file, onDownload }: { file: FileRef; onDownload?: (file: FileRef) => void }) {
  const chip = "flex max-w-40 items-center gap-1 rounded-sm border bg-muted/50 px-1.5 text-xs leading-5";
  const body = (
    <>
      <FileIcon className="size-3 shrink-0" />
      <span className="truncate">{file.name}</span>
    </>
  );
  if (!onDownload) {
    return (
      <span className={chip} title={`${file.name} (download available soon)`}>
        {body}
      </span>
    );
  }
  return (
    <button type="button" onClick={() => onDownload(file)} className={`${chip} hover:bg-accent`} title={file.name}>
      {body}
    </button>
  );
}

/** The files of a file cell: an image gets a thumbnail that opens a lightbox (CE-O2), anything else the plain chip. */
function FileCell({ col, row, files }: { col: ColumnDTO; row: RowDTO; files: FileRef[] }) {
  const { tableId } = React.useContext(CellEnvContext);
  return (
    <span className="flex min-w-0 items-center gap-1">
      {files.map((f) => (tableId ? <FilePreview key={f.path} tableId={tableId} rowId={row.id} columnId={col.id} file={f} variant="chip" /> : <FileChip key={f.path} file={f} />))}
    </span>
  );
}

const text = (s: string) => <span className="truncate">{s}</span>;

/** The read-only renderer of one column. `value` is `rawValue(col, row)`. */
export function cellRenderer(col: ColumnDTO): (ctx: { row: RowDTO; value: unknown }) => React.ReactNode {
  return ({ row, value }) => {
    if (col.type === "status") return <StatusEnvCell col={col} row={row} />;
    // display text only: the cell's data-value, the "is empty" filter, the export and the editor still see no value
    if (col.type === "member" && isEmpty(value)) return <span className="truncate text-muted-foreground">Unassigned</span>;
    if (isEmpty(value)) return null;
    switch (col.type) {
      case "checkbox":
        return value === true ? <CheckIcon className="size-4 text-primary" aria-label="Yes" /> : null;
      case "currency":
        return text(formatCurrency(Number(value), col.options.currency, col.options.precision));
      case "auto_number":
        return <IdCell row={row} />;
      case "number":
        return text(typeof value === "number" && col.options.precision !== undefined ? value.toFixed(col.options.precision) : String(value));
      case "date":
        return text(formatDate(String(value)));
      case "datetime":
      case "created_at":
      case "updated_at":
        return text(formatDateTime(String(value)));
      case "single_select": {
        const opt = choiceOf(col, String(value));
        return <ChoicePill color={opt?.color}>{opt?.label ?? String(value)}</ChoicePill>;
      }
      case "multi_select":
        return (
          <span className="flex min-w-0 items-center gap-1">
            {(value as string[]).map((v) => {
              const opt = choiceOf(col, v);
              return (
                <ChoicePill key={v} color={opt?.color}>
                  {opt?.label ?? v}
                </ChoicePill>
              );
            })}
          </span>
        );
      case "member":
      case "created_by":
      case "updated_by":
        return <MemberCell userId={String(value)} />;
      case "link":
        return <LinkCell col={col} value={value as LinkRef} />;
      case "file":
        return <FileCell col={col} row={row} files={value as FileRef[]} />;
      case "photo_checklist":
        return text(COLUMN_TYPES.get("photo_checklist").format(col, value as CellValue)); // "3 of 5 shots"; the checklist UI is CE-O3 PR 2
      case "location": {
        const summary = COLUMN_TYPES.get("location").format(col, value as CellValue);
        const parsed = LocationValueSchema.safeParse(value);
        if (!parsed.success) return text(summary);
        // The summary stays as the link text for screen readers; the map opens only on click.
        return (
          <a
            className="truncate underline underline-offset-2"
            href={locationMapUrl(parsed.data)}
            target="_blank"
            rel="noreferrer noopener"
            aria-label={`${summary}, open map in a new tab`}
            onClick={(e) => e.stopPropagation()}
          >
            {summary}
          </a>
        );
      }
      case "url":
        return text(String(value));
      default:
        return text(String(value));
    }
  };
}
