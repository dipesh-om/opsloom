"use client";

import Link from "next/link";
import { encodeFilters, opsRowLink, type LinkRef, type RowDetailDTO } from "@wb/types";
import { incomingLinkFilters, linkedRowLabel, useTableMeta } from "@wb/core/table-grid";
import { useOps } from "@/components/ops-context";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { LowerSection } from "./lower-section";

/** `/<ws>/t/<table>?f=…`: the table's grid filtered to the rows that link to `rowId` through `columnKey`. */
function incomingLinksHref(seg: string, tableId: string, columnKey: string, rowId: string): string {
  return `/${seg}/t/${tableId}?f=${encodeFilters(incomingLinkFilters(columnKey, rowId))}`;
}

function RowLink({ seg, tableId, row }: { seg: string; tableId: string; row: LinkRef }) {
  return (
    <Link href={opsRowLink(seg, tableId, row.id)} className="truncate text-sm hover:underline">
      {linkedRowLabel(row)}
    </Link>
  );
}

function OutgoingLinks({ detail }: { detail: RowDetailDTO }) {
  const { seg } = useOps();
  const byColumn = new Map<string, LinkRef[]>();
  for (const l of detail.linksOut) byColumn.set(l.columnKey, [...(byColumn.get(l.columnKey) ?? []), l.row]);
  if (byColumn.size === 0) return null;
  return (
    <div className="space-y-1">
      {[...byColumn].map(([columnKey, rows]) => {
        const col = detail.columns.find((c) => c.key === columnKey);
        const target = col?.linkTableId;
        return (
          <div key={columnKey} className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <span className="text-muted-foreground">{col?.label ?? columnKey}</span>
            {rows.map((r) => (target ? <RowLink key={r.id} seg={seg} tableId={target} row={r} /> : <span key={r.id}>{linkedRowLabel(r)}</span>))}
          </div>
        );
      })}
    </div>
  );
}

function IncomingLinks({ rowId, entry }: { rowId: string; entry: RowDetailDTO["linksIn"][number] }) {
  const { seg } = useOps();
  const meta = useTableMeta(entry.tableId);
  const tableName = meta.data?.name ?? (meta.isError ? "an unavailable table" : "…");
  const column = meta.data?.columns.find((c) => c.key === entry.columnKey);
  return (
    <section aria-label={`Linked from ${tableName}`} className="space-y-1 rounded-md border p-3">
      <h3 className={sectionTitleClass}>
        Linked from {tableName}
        {column && <span className="font-normal text-muted-foreground"> via {column.label}</span>}
        <span className="font-normal text-muted-foreground"> <span aria-hidden>·</span> {entry.total}</span>
      </h3>
      {meta.isError && <p role="status" className="text-xs text-muted-foreground">Table details are unavailable.</p>}
      <ul className="space-y-0.5">
        {entry.rows.map((r) => (
          <li key={r.id}>
            <RowLink seg={seg} tableId={entry.tableId} row={r} />
          </li>
        ))}
      </ul>
      {entry.total > 0 && (
        <Link href={incomingLinksHref(seg, entry.tableId, entry.columnKey, rowId)} className="text-sm text-primary hover:underline">
          Show all ({entry.total})
          {entry.total > entry.rows.length && <span className="ml-1 text-muted-foreground">+{entry.total - entry.rows.length} more</span>}
        </Link>
      )}
    </section>
  );
}

/** Links both ways (spec §3.5): the rows this record links to, and per linking column the rows that link to it. */
export function LinksPanel({ rowId, detail, preview = false }: { rowId: string; detail: RowDetailDTO; preview?: boolean }) {
  // view as: `detail.access` is the subject's; links through their hidden columns are dropped, and incoming links
  // (the caller's row scope, not the subject's) are not previewed
  const shown = preview ? { ...detail, linksOut: detail.linksOut.filter((l) => detail.access.columns[l.columnKey] !== "hidden") } : detail;
  // a relation with no rows linking here is noise, not a box
  const linksIn = preview ? [] : detail.linksIn.filter((e) => e.total > 0);
  const hasIncoming = detail.linksIn.some((e) => e.total > 0);
  if (shown.linksOut.length === 0 && linksIn.length === 0 && !(preview && hasIncoming)) return null;
  return (
    <LowerSection title="Links to" testId="links-panel" className="space-y-3">
      <OutgoingLinks detail={shown} />
      {preview && hasIncoming && <p data-testid="links-in-not-previewed" className="text-xs text-muted-foreground">Incoming links are not previewed</p>}
      {linksIn.map((entry) => (
        <IncomingLinks key={`${entry.tableId}:${entry.columnKey}`} rowId={rowId} entry={entry} />
      ))}
    </LowerSection>
  );
}
