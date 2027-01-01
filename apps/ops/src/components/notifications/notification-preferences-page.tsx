"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellIcon } from "lucide-react";
import type { UserNotificationPreferences } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Switch } from "@wb/ui/components/switch";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { useOps } from "@/components/ops-context";
import { CHANNEL_LABEL, catalogRows, changesBody, isOn, purposeLabel, saveMessage, toggleKey, withoutSent } from "./preferences";

export function NotificationPreferencesPage() {
  const { workspaceId, workspaceName } = useOps();
  const platform = usePlatform();
  const qc = useQueryClient();
  const path = `/v1/workspaces/${workspaceId}/me/notification-preferences`;
  const qk = ["ws", workspaceId, "me", "notification-preferences"] as const;
  const view = useQuery({ queryKey: qk, queryFn: () => platform.get<UserNotificationPreferences>(path) });
  const [draft, setDraft] = React.useState<Map<string, boolean>>(new Map());
  const [error, setError] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState(false);

  const save = useMutation({
    mutationFn: (body: NonNullable<ReturnType<typeof changesBody>>) => platform.put<UserNotificationPreferences>(path, body),
    onSuccess: (next, sent) => {
      qc.setQueryData(qk, next);
      setDraft((d) => withoutSent(d, sent));
      setError(null);
      setSaved(true);
    },
    onError: (e) => {
      setError(saveMessage(e));
      setSaved(false);
    },
  });

  const rows = view.data ? catalogRows(view.data) : [];
  const body = view.data ? changesBody(view.data, draft) : null;
  const on = (purpose: string, channel: "email" | "sms" | "whatsapp") => draft.get(toggleKey({ purpose, channel })) ?? (view.data ? isOn(view.data, { purpose, channel }) : true);
  const set = (purpose: string, channel: "email" | "sms" | "whatsapp", value: boolean) => {
    setSaved(false);
    setError(null);
    setDraft((d) => new Map(d).set(toggleKey({ purpose, channel }), value));
  };

  return (
    <>
      <PageHeader crumbs={[{ label: workspaceName }, { label: "Notification preferences" }]} />
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Choose which messages you receive and where. Your workspace admin may still switch a message off for your role, and sign-in and security messages are always sent.
        </p>
        {view.isPending ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : view.isError ? (
          <ErrorState title="Couldn't load your preferences" onRetry={() => void view.refetch()} retrying={view.isFetching} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<BellIcon />} title="No messages to choose from yet" description="Messages appear here once your workspace has sent them." />
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (body) save.mutate(body);
            }}
          >
            <ul className="flex flex-col divide-y rounded-lg border" data-testid="notif-prefs">
              {rows.map((r) => (
                <li key={r.purpose} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between" data-testid={`notif-row-${r.purpose}`}>
                  <h2 id={`notif-h-${r.purpose}`} className={sectionTitleClass}>{purposeLabel(r.purpose)}</h2>
                  <div role="group" aria-labelledby={`notif-h-${r.purpose}`} className="flex flex-wrap gap-4">
                    {r.channels.map((ch) => {
                      const id = `notif-${r.purpose}-${ch}`;
                      return (
                        <div key={ch} className="flex items-center gap-2">
                          <Switch
                            id={id}
                            checked={on(r.purpose, ch)}
                            disabled={save.isPending}
                            onCheckedChange={(v) => set(r.purpose, ch, v)}
                            aria-label={`${purposeLabel(r.purpose)} by ${CHANNEL_LABEL[ch]}`}
                            data-testid={id}
                          />
                          <label htmlFor={id} className="text-sm">
                            {CHANNEL_LABEL[ch]}
                          </label>
                        </div>
                      );
                    })}
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={!body || save.isPending} data-testid="notif-save">
                {save.isPending ? "Saving…" : "Save changes"}
              </Button>
              <Button type="button" variant="outline" onClick={() => { setError(null); setDraft(new Map()); }} disabled={!body || save.isPending}>
                Cancel
              </Button>
            </div>
            {error && (
              <p role="alert" className="text-sm text-red-800 dark:text-red-300" data-testid="notif-error">
                {error} Nothing was saved.
              </p>
            )}
          </form>
        )}
        <div role="status" aria-live="polite" className="text-sm text-muted-foreground" data-testid="notif-status">
          {saved ? "Preferences saved." : ""}
        </div>
      </div>
    </>
  );
}
