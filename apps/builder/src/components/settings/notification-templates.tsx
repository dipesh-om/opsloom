"use client";

// The template list: one row per (key, channel, locale) with its published and draft version numbers.
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { FileTextIcon, PlusIcon } from "lucide-react";
import { relativeTime } from "@wb/core/format";
import type { NotificationTemplate } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { TemplateEditor } from "./notification-template-editor";
import { CHANNEL_LABEL } from "./notifications-view";

export function NotificationTemplates() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  // `"new"` = the create dialog, an id = that template's editor
  const [open, setOpen] = React.useState<string | null>(null);
  const list = useQuery({ queryKey: qk.notificationTemplates(wsId), queryFn: () => platform.get<NotificationTemplate[]>(`/v1/workspaces/${wsId}/notification-templates`) });
  const rows = list.data ?? [];

  return (
    <div className="space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">Messages the platform sends. Sends use the published version; edits go to a draft until you publish it.</p>
        <Button size="sm" onClick={() => setOpen("new")}>
          <PlusIcon />
          New template
        </Button>
      </div>
      {list.isPending ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : list.isError ? (
        <EmptyState icon={<FileTextIcon />} title="Couldn't load templates" description={describeError(list.error).title} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<FileTextIcon />} title="No templates yet" description="Create a template to send a message from a workflow or the platform." />
      ) : (
        <div className="rounded-md border">
          <Table data-testid="template-table" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Templates", className: "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" }}>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-3">Name</TableHead>
                <TableHead>Key</TableHead>
                <TableHead>Channel</TableHead>
                <TableHead>Published</TableHead>
                <TableHead>Draft</TableHead>
                <TableHead>Updated</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((t) => (
                <TableRow key={t.id} data-testid="template-row" data-key={t.key}>
                  <TableCell className="max-w-56 py-1.5 pl-3 whitespace-normal">
                    <button type="button" className="text-left font-medium [overflow-wrap:anywhere] underline-offset-2 hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center" onClick={() => setOpen(t.id)}>
                      {t.name}
                    </button>
                  </TableCell>
                  <TableCell className="py-1.5 font-mono text-xs">
                    {t.key} <span className="text-muted-foreground">({t.locale})</span>
                  </TableCell>
                  <TableCell className="py-1.5 text-xs">{CHANNEL_LABEL[t.channel]}</TableCell>
                  <TableCell className="py-1.5 text-xs">{t.publishedVersionNo ? `v${t.publishedVersionNo}` : <span className="text-muted-foreground">Not published</span>}</TableCell>
                  <TableCell className="py-1.5">{t.draftVersionNo ? <Badge variant="outline">Draft v{t.draftVersionNo}</Badge> : <span className="text-xs text-muted-foreground">-</span>}</TableCell>
                  <TableCell className="py-1.5 text-xs text-muted-foreground" suppressHydrationWarning>
                    {relativeTime(t.updatedAt)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {open && <TemplateEditor templateId={open === "new" ? null : open} onClose={() => setOpen(null)} onCreated={(id) => setOpen(id)} />}
    </div>
  );
}
