"use client";

import * as React from "react";
import Link from "next/link";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { opsRowLink, type ColumnDTO, type RelatedGroup, type RelatedItem, type RelatedKind, type RelatedRowsResult, type RowDetailDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { usePlatform } from "@wb/core/platform/react";
import { formatDateTime } from "@wb/core/format";
import { plainText, tk, useMemberNames, useTableMeta } from "@wb/core/table-grid";
import { useOps } from "@/components/ops-context";
import { LowerSection } from "./lower-section";
import { changeSummary, historyOf, rowSummary, visibleGroups } from "./related-view";

const KINDS: { kind: RelatedKind; title: string }[] = [
  { kind: "link", title: "Related records" },
  { kind: "step", title: "Workflow runs" },
  { kind: "field_history", title: "Change history" },
];
const PAGE = 20;

const relatedUrl = (tableId: string, rowId: string, q: Record<string, string>) => `/v1/tables/${tableId}/rows/${rowId}/related?${new URLSearchParams(q)}`;

/** A related record: its title (a link to the record) and its first filled columns. Masked values say so. */
function RowItem({ item }: { item: Extract<RelatedItem, { type: "row" }> }) {
  const { seg } = useOps();
  const meta = useTableMeta(item.tableId);
  const s = rowSummary(item.row, meta.data?.columns ?? [], (c, v) => plainText(c, v, undefined));
  return (
    <div className="space-y-0.5 text-sm">
      <Link href={opsRowLink(seg, item.tableId, item.row.id)} className="font-medium hover:underline">{s.title}</Link>
      {s.fields.length > 0 && <dl className="flex flex-wrap gap-x-4 gap-y-0.5 text-muted-foreground">
        {s.fields.map((f) => (
          <div key={f.label} className="flex gap-1">
            <dt>{f.label}</dt>
            <dd className="text-foreground">{f.text}{f.masked && <span className="sr-only"> (masked)</span>}</dd>
          </div>
        ))}
      </dl>}
    </div>
  );
}

function ChangeItem({ item, column }: { item: Extract<RelatedItem, { type: "change" }>; column: ColumnDTO | undefined }) {
  const names = useMemberNames(useOps().workspaceId);
  const c = changeSummary(item, column, (col, v) => plainText(col, v, undefined));
  return (
    <p className="text-sm">
      <span className="text-muted-foreground">{c.from}</span> <span aria-hidden>→</span><span className="sr-only"> changed to </span> <span className="font-medium">{c.to}</span>
      <span className="block text-xs text-muted-foreground">{formatDateTime(c.at)}{c.actorId && names?.get(c.actorId) ? ` · ${names.get(c.actorId)}` : ""}</span>
    </p>
  );
}

/** The newest run of a workflow on this record: workflow, number, status and state, and when it last moved. */
function RunItem({ item }: { item: Extract<RelatedItem, { type: "run" }> }) {
  const { run } = item;
  return (
    <p className="text-sm">
      <span className="font-medium">{run.workflowName}</span> <span className="text-muted-foreground">#{run.runNo}</span> · {run.status}{run.state ? ` · ${run.state.name}` : ""}
      <span className="block text-xs text-muted-foreground">{formatDateTime(run.updatedAt)}</span>
    </p>
  );
}

/** One move of the record into a state (a start, transition, timer…): from → to, the run, who, and when. Refs and time only. */
function StepItem({ item }: { item: Extract<RelatedItem, { type: "step" }> }) {
  const names = useMemberNames(useOps().workspaceId);
  const who = item.actorId ? names?.get(item.actorId) : undefined;
  return (
    <p className="text-sm">
      {item.fromState && <><span className="text-muted-foreground">{item.fromState.name}</span> <span aria-hidden>→</span><span className="sr-only"> moved to </span> </>}
      <span className="font-medium">{item.toState.name}</span> <span className="text-muted-foreground">· run #{item.runNo}</span>
      <span className="block text-xs text-muted-foreground">{formatDateTime(item.at)}{who ? ` · ${who}` : ""}</span>
    </p>
  );
}

function Item({ item, column }: { item: RelatedItem; column: ColumnDTO | undefined }) {
  if (item.type === "row") return <RowItem item={item} />;
  if (item.type === "run") return <RunItem item={item} />;
  if (item.type === "step") return <StepItem item={item} />;
  return <ChangeItem item={item} column={column} />;
}

/** The older records of one group, fetched on demand and paged (`history=all`, `nextCursor`). */
function History({ tableId, rowId, group, column }: { tableId: string; rowId: string; group: RelatedGroup["group"]; column: ColumnDTO | undefined }) {
  const platform = usePlatform();
  const q = useInfiniteQuery({
    queryKey: [...tk.row(tableId, rowId), "related", group.kind, group.key, "history"] as const,
    initialPageParam: "",
    queryFn: ({ pageParam }) => platform.get<RelatedRowsResult>(relatedUrl(tableId, rowId, { kind: group.kind, key: group.key, history: "all", limit: String(PAGE), ...(pageParam ? { cursor: pageParam } : {}) })),
    getNextPageParam: (last) => last.groups.find((g) => g.group.key === group.key)?.nextCursor || undefined,
  });
  const items = historyOf(q.data?.pages ?? [], group.key);
  // "Load more" unmounts with the last page: focus moves to the first new item, and the append is announced
  const list = React.useRef<HTMLUListElement>(null);
  const before = React.useRef<number | null>(null);
  const [announce, setAnnounce] = React.useState("");
  React.useEffect(() => {
    if (before.current === null || items.length <= before.current) return;
    (list.current?.children[before.current] as HTMLElement | undefined)?.focus();
    setAnnounce(`${items.length - before.current} more records loaded`);
    before.current = null;
  }, [items.length]);
  if (q.isError) return <p role="status" className="text-xs text-destructive">History could not be loaded. <button type="button" className="underline" onClick={() => void q.refetch()}>Retry</button></p>;
  if (q.isPending) return <p role="status" className="text-xs text-muted-foreground">Loading history…</p>;
  return (
    <div className="space-y-2">
      {items.length === 0 ? <p className="text-xs text-muted-foreground">No older records.</p> : <ul ref={list} aria-label={`${group.label}, older records`} className="space-y-2 border-l pl-3">{items.map((it, i) => <li key={it.type === "row" ? it.row.id : it.type === "run" ? it.run.id : `${it.at}:${i}`} tabIndex={-1} className="outline-none focus-visible:ring-[3px] focus-visible:ring-ring"><Item item={it} column={column} /></li>)}</ul>}
      {q.hasNextPage && <Button type="button" variant="outline" size="sm" aria-label={`Load more, ${group.label}`} disabled={q.isFetchingNextPage} onClick={() => { before.current = items.length; void q.fetchNextPage(); }}>{q.isFetchingNextPage ? "Loading…" : "Load more"}</Button>}
      <p role="status" aria-live="polite" className="sr-only">{announce}</p>
    </div>
  );
}

function Group({ tableId, rowId, g, columns }: { tableId: string; rowId: string; g: RelatedGroup; columns: readonly ColumnDTO[] }) {
  const [open, setOpen] = React.useState(false);
  const column = g.group.kind === "field_history" ? columns.find((c) => c.id === g.group.key) : undefined;
  const panelId = React.useId();
  return (
    <section aria-label={g.group.label} className="space-y-1.5 rounded-md border p-3">
      <h4 className={sectionTitleClass}>{g.group.label}</h4>
      {g.latest ? <Item item={g.latest} column={column} /> : <p className="text-sm text-muted-foreground">No run yet.</p>}
      <><button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)} className="min-h-6 text-sm text-primary outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring pointer-coarse:min-h-11">
        {open ? "Hide history" : "History"}<span className="sr-only">, {g.group.label}</span>
      </button>
      <div id={panelId} hidden={!open}>{open && <History tableId={tableId} rowId={rowId} group={g.group} column={column} />}</div></>
    </section>
  );
}

/** The groups of one kind: fetched when the section is first opened (it is not mounted while closed). */
function KindBody({ tableId, rowId, kind, title, columns, hideEmpty }: { tableId: string; rowId: string; kind: RelatedKind; title: string; columns: readonly ColumnDTO[]; hideEmpty: boolean }) {
  const platform = usePlatform();
  const q = useQuery({
    queryKey: [...tk.row(tableId, rowId), "related", kind] as const,
    queryFn: () => platform.get<RelatedRowsResult>(relatedUrl(tableId, rowId, { kind })),
  });
  const groups = visibleGroups(q.data, { hideEmpty });
  if (q.isError) return <p role="status" className="text-xs text-muted-foreground">{title} could not be loaded. <button type="button" className="underline" onClick={() => void q.refetch()}>Retry</button></p>;
  if (q.isPending) return <p role="status" className="text-xs text-muted-foreground">Loading…</p>;
  if (groups.length === 0) return <p className="text-sm text-muted-foreground">Nothing here yet.</p>;
  return <>{groups.map((g) => <Group key={g.group.key} tableId={tableId} rowId={rowId} g={g} columns={columns} />)}</>;
}

/** One related section, closed until the person opens it. */
function Kind(props: { tableId: string; rowId: string; kind: RelatedKind; title: string; columns: readonly ColumnDTO[]; hideEmpty: boolean }) {
  return (
    <LowerSection title={props.title} testId={`related-${props.kind}`}>
      <KindBody {...props} />
    </LowerSection>
  );
}

/**
 * Related records and change history of this record (CE-O6): what other tables hold about it, and what changed in its own
 * columns, each group with its latest record and the older ones behind "History". The server decides what the reader may
 * see (no view grant: the group is absent; masked values come masked), so nothing is filtered or counted here.
 * Not shown while viewing as another user: the endpoint answers for the caller, not the subject.
 */
export function RelatedPanel({ tableId, rowId, detail, preview = false, hideEmpty = false }: { tableId: string; rowId: string; detail: RowDetailDTO; preview?: boolean; hideEmpty?: boolean }) {
  if (preview) return null;
  return (
    <div data-testid="related-panel" className="space-y-3">
      {KINDS.map((k) => <Kind key={k.kind} tableId={tableId} rowId={rowId} kind={k.kind} title={k.title} columns={detail.columns} hideEmpty={hideEmpty} />)}
    </div>
  );
}
