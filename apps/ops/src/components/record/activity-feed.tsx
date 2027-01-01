"use client";

import * as React from "react";
import { ArrowRightLeftIcon, MessageSquareIcon, PaperclipIcon, PencilLineIcon, PlugZapIcon, PlusIcon, StickyNoteIcon, UserPlusIcon, WorkflowIcon, ZapIcon } from "lucide-react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { ActivityItem, ActivityKind, ColumnDTO, Page } from "@wb/types";
import { collabErrorMessage, collapseEdits, restrictActivityToColumns } from "@wb/core/record/collab";
import { usePlatform } from "@wb/core/platform/react";
import { plainText } from "@wb/core/table-grid";
import { tk } from "@wb/core/table-grid/keys";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { useMembers } from "./collab-data";
import { downloadAttachment } from "./attachments-tab";
import { MentionedText } from "./comments-tab";
import { formatDateTime } from "@wb/core/format";
import { changeLines, headline, type Change } from "./activity-view";

const PAGE = 100;

const ICONS: Record<ActivityKind, React.ComponentType<{ className?: string }>> = {
  created: PlusIcon,
  edit: PencilLineIcon,
  inflow: ZapIcon,
  transition: ArrowRightLeftIcon,
  workflow_write: WorkflowIcon,
  assignment: UserPlusIcon,
  comment: MessageSquareIcon,
  note: StickyNoteIcon,
  attachment: PaperclipIcon,
  integration: PlugZapIcon,
};

/** The unified feed of one row (`previewColumns`: a view-as subject's column access), newest first, 100 per page (keyset by the server's `nextCursor` sent as `before`). */
export function ActivityFeed({ tableId, rowId, columns, previewColumns }: { tableId: string; rowId: string; columns: ColumnDTO[]; previewColumns?: Record<string, string> }) {
  const platform = usePlatform();
  const q = useInfiniteQuery({
    queryKey: tk.activity(tableId, rowId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => platform.get<Page<ActivityItem>>(`/v1/tables/${tableId}/rows/${rowId}/activity`, { limit: String(PAGE), ...(pageParam ? { before: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
  });
  // the server collapses within a page; this joins runs a page boundary split
  // view as: `previewColumns` is the subject's column access, so what is hidden for them never shows
  const items = React.useMemo(() => {
    const all = collapseEdits((q.data?.pages ?? []).flatMap((p) => p.items));
    return previewColumns ? restrictActivityToColumns(all, previewColumns) : all;
  }, [q.data, previewColumns]);
  if (q.isPending) return <Skeleton className="m-3 h-24" />;
  if (q.isError) return <p role="alert" className="p-3 text-sm text-destructive">{collabErrorMessage(q.error)}</p>;
  if (items.length === 0) return <EmptyState icon={<PencilLineIcon />} title="No activity yet" description="Edits, comments, files and workflow steps of this record show up here." />;
  return (
    <div>
      <ol className="divide-y" aria-label="Activity">
        {items.map((it) => (
          <li key={it.id} data-kind={it.kind} className="px-3 py-2.5">
            <ActivityRow item={it} columns={columns} />
          </li>
        ))}
      </ol>
      {q.hasNextPage && (
        <div className="p-3 text-center">
          <Button type="button" variant="outline" size="sm" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            {q.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
    </div>
  );
}

function DownloadLink({ id, name }: { id: string; name: string }) {
  const platform = usePlatform();
  const [error, setError] = React.useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="mt-0.5 text-xs text-primary underline-offset-2 hover:underline"
        aria-label={`Download ${name}`}
        onClick={() => {
          setError(null);
          downloadAttachment(platform, id, name).catch((err: unknown) => setError(collabErrorMessage(err)));
        }}
      >
        Download
      </button>
      {error && <span role="alert" className="ml-2 text-xs text-destructive">{error}</span>}
    </>
  );
}

function ActivityRow({ item, columns }: { item: ActivityItem; columns: ColumnDTO[] }) {
  const { nameOf, all } = useMembers();
  const Icon = ICONS[item.kind];
  const d = item.data;
  const label = (key: string) => columns.find((c) => c.key === key)?.label ?? key;
  // line 1 is always "<actor> <what they did> at <time>"; the details come below it
  const segs = headline(item, { label, nameOf });
  let extra: React.ReactNode = null;
  if (item.kind === "edit" || item.kind === "inflow" || item.kind === "workflow_write") {
    const lines = changeLines((Array.isArray(d.changes) ? d.changes : []) as Change[], columns, (col, v) => plainText(col, v, all));
    if (lines.length > 0) {
      extra = (
        <ul className="mt-1 space-y-0.5 text-xs">
          {lines.map((l, i) => (
            <li key={i}>
              {l.label}: <span className="text-muted-foreground">{l.from}</span> <span aria-hidden>→</span>
              <span className="sr-only"> changed to </span>
              <span className="ml-1 text-foreground">{l.to}</span>
            </li>
          ))}
        </ul>
      );
    }
  } else if ((item.kind === "comment" || item.kind === "note") && d.deleted !== true) {
    const mentioned = (Array.isArray(d.mentions) ? (d.mentions as string[]) : []).map((id) => all.find((m) => m.userId === id)?.fullName).filter((n): n is string => !!n);
    extra = (
      <div className="mt-1 rounded-md border bg-muted/30 p-2">
        {typeof d.title === "string" && d.title && <p className="text-sm font-semibold">{d.title}</p>}
        <MentionedText text={String(d.body ?? "")} names={mentioned} />
      </div>
    );
  } else if (item.kind === "attachment" && typeof d.attachmentId === "string") {
    extra = <DownloadLink id={d.attachmentId} name={String(d.name ?? "file")} />;
  }
  return (
    <div className="flex gap-2.5 text-sm">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p>
          {segs.map((x, i) => (x.strong ? <span key={i} className="font-medium">{x.text}</span> : <React.Fragment key={i}>{x.text}</React.Fragment>))}
          {" at "}
          <time dateTime={item.at} title={formatDateTime(item.at)}>
            {formatDateTime(item.at)}
          </time>
        </p>
        {extra}
      </div>
    </div>
  );
}
