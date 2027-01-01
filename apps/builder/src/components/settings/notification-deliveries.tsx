"use client";

// The delivery log: newest first, filter by status and channel, keyset paging. Recipients arrive masked (`***` + last 4).
import * as React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { InboxIcon } from "lucide-react";
import { formatDateTime, relativeTime } from "@wb/core/format";
import { DeliveryStatusEnum, TemplateChannelEnum, type DeliveryPage, type DeliveryStatus, type TemplateChannel } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { CHANNEL_LABEL, DELIVERY_LABEL, DELIVERY_TONE, deliveryReason } from "./notifications-view";

const ALL = "all";

export function NotificationDeliveries() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const [status, setStatus] = React.useState<DeliveryStatus | typeof ALL>(ALL);
  const [channel, setChannel] = React.useState<TemplateChannel | typeof ALL>(ALL);
  const filter = { ...(status !== ALL && { status }), ...(channel !== ALL && { channel }) };
  const q = useInfiniteQuery({
    queryKey: qk.notificationDeliveries(wsId, filter),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => platform.get<DeliveryPage>(`/v1/workspaces/${wsId}/notification-deliveries`, { ...filter, limit: 25, before: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="space-y-3 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Status" htmlFor="delivery-status" className="w-40">
          <Select value={status} onValueChange={(v) => setStatus(v as DeliveryStatus | typeof ALL)}>
            <SelectTrigger id="delivery-status" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Any status</SelectItem>
              {DeliveryStatusEnum.options.map((s) => (
                <SelectItem key={s} value={s}>
                  {DELIVERY_LABEL[s]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Channel" htmlFor="delivery-channel" className="w-40">
          <Select value={channel} onValueChange={(v) => setChannel(v as TemplateChannel | typeof ALL)}>
            <SelectTrigger id="delivery-channel" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Any channel</SelectItem>
              {TemplateChannelEnum.options.map((c) => (
                <SelectItem key={c} value={c}>
                  {CHANNEL_LABEL[c]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Button variant="outline" size="sm" onClick={() => void q.refetch()} disabled={q.isFetching}>
          Refresh
        </Button>
      </div>
      {q.isPending ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : q.isError ? (
        <EmptyState icon={<InboxIcon />} title="Couldn't load the delivery log" description={describeError(q.error).title} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<InboxIcon />} title="No deliveries" description={status === ALL && channel === ALL ? "Messages sent by this workspace appear here." : "Nothing matches these filters."} />
      ) : (
        <>
          <div className="rounded-md border">
            <Table data-testid="delivery-table" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Delivery log", className: "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" }}>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-3">When</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Channel</TableHead>
                  <TableHead>Purpose</TableHead>
                  <TableHead>To</TableHead>
                  <TableHead>Template</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((d) => (
                  <TableRow key={d.id} data-testid="delivery-row" data-status={d.status}>
                    <TableCell className="py-1.5 pl-3 text-xs text-muted-foreground" suppressHydrationWarning title={formatDateTime(d.createdAt)}>
                      {relativeTime(d.createdAt)}
                    </TableCell>
                    <TableCell className="py-1.5">
                      <StatusBadge tone={DELIVERY_TONE[d.status]}>{DELIVERY_LABEL[d.status]}</StatusBadge>
                      {d.attempts > 1 && <span className="ml-1 text-[11px] text-muted-foreground">{d.attempts} attempts</span>}
                      {deliveryReason(d) && (
                        <p className="mt-0.5 max-w-64 text-[11px] break-words text-muted-foreground" data-testid="delivery-error">
                          {deliveryReason(d)}
                        </p>
                      )}
                    </TableCell>
                    <TableCell className="py-1.5 text-xs">{CHANNEL_LABEL[d.channel]}</TableCell>
                    <TableCell className="py-1.5 text-xs">{d.purpose ?? "-"}</TableCell>
                    <TableCell className="py-1.5 font-mono text-xs">{d.recipient}</TableCell>
                    <TableCell className="py-1.5 text-xs">{d.templateKey ? `${d.templateKey} v${d.templateVersion ?? "?"}` : "Direct message"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="text-xs text-muted-foreground" data-testid="delivery-retry-note">A failed message is not resent from this log: the message is erased once the send finishes.</p>
          {q.hasNextPage && (
            <Button variant="outline" size="sm" onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
              {q.isFetchingNextPage ? "Loading..." : "Load more"}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
