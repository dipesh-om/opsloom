"use client";

// Which channels can send, and a test message to yourself (SP1-06b). The server says only "configured, through SMTP"; no
// host, address or credential is ever shown. The test goes through the delivery outbox: its outcome (sent, or the error) is
// polled here and is also in the delivery log.
import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RadioIcon } from "lucide-react";
import { toast } from "sonner";
import type { ChannelStatus, NotificationDelivery } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { CHANNEL_LABEL, DELIVERY_LABEL, DELIVERY_TONE, isOpenDelivery } from "./notifications-view";

const ADAPTER: Record<NonNullable<ChannelStatus["adapter"]>, string> = { smtp: "SMTP", nest: "Nest", log: "Log only (nothing leaves this deployment)" };

export function NotificationChannels() {
  const platform = usePlatform();
  const qc = useQueryClient();
  const { wsId } = useWorkspace();
  const [testId, setTestId] = React.useState<string | null>(null);
  const channels = useQuery({ queryKey: qk.notificationChannels(wsId), queryFn: () => platform.get<ChannelStatus[]>(`/v1/workspaces/${wsId}/notification-channels`) });
  const test = useMutation({
    mutationFn: () => platform.post<NotificationDelivery>(`/v1/workspaces/${wsId}/notification-channels/email/test`, {}),
    onSuccess: (d) => {
      setTestId(d.id);
      void qc.invalidateQueries({ queryKey: ["notification-deliveries", wsId] });
    },
    onError: (e) => toast.error(describeError(e).title),
  });
  // The test delivery, polled until it is no longer open.
  const sent = useQuery({
    queryKey: qk.notificationDelivery(wsId, testId ?? ""),
    enabled: testId !== null,
    queryFn: () => platform.get<NotificationDelivery>(`/v1/workspaces/${wsId}/notification-deliveries/${testId}`),
    refetchInterval: (q) => (q.state.data && !isOpenDelivery(q.state.data.status) ? false : 1500),
  });
  const d = sent.data;

  return (
    <div className="space-y-3 p-4">
      {channels.isPending ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : channels.isError ? (
        <EmptyState icon={<RadioIcon />} title="Couldn't load the channels" description={describeError(channels.error).title} />
      ) : (
        <ul className="divide-y rounded-md border" data-testid="channel-list" aria-label="Notification channels">
          {channels.data.map((c) => (
            <li key={c.channel} className="flex flex-wrap items-center gap-3 p-3" data-testid={`channel-${c.channel}`} data-configured={c.configured}>
              <div className="min-w-32 flex-1">
                <p className="text-sm font-medium">{CHANNEL_LABEL[c.channel]}</p>
                <p className="text-xs text-muted-foreground">{c.configured && c.adapter ? `Sends through ${ADAPTER[c.adapter]}` : c.configured ? "Configured" : "Not configured on this deployment"}</p>
                {c.channel !== "email" && <p className="text-xs text-muted-foreground">No test send: a member has no phone number on file here.</p>}
              </div>
              <StatusBadge tone={c.configured ? "success" : "neutral"}>{c.configured ? "Configured" : "Not configured"}</StatusBadge>
              {c.channel === "email" && (
                <Button variant="outline" size="sm" className="min-h-11 sm:min-h-0" disabled={!c.configured || test.isPending} onClick={() => test.mutate()}>
                  {test.isPending ? "Sending..." : "Send a test to me"}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {d && (
        <p className="text-sm" role="status" data-testid="test-send-result">
          Test message: <StatusBadge tone={DELIVERY_TONE[d.status]}>{DELIVERY_LABEL[d.status]}</StatusBadge>
          {d.error && (
            <span className="ml-2 text-muted-foreground">
              {d.errorCode ? `${d.errorCode}: ` : ""}
              {d.error}
            </span>
          )}
          <span className="ml-2 text-xs text-muted-foreground">Also in the delivery log.</span>
        </p>
      )}
    </div>
  );
}
