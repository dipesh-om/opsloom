"use client";

import * as React from "react";
import { FileStackIcon, PlusIcon } from "lucide-react";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { NewFromTemplateDialog } from "@/components/workflow/template-dialogs";
import { CreateWorkflowDialog } from "@/components/workflow/workflows-list";
import { HomeAttention } from "./home-attention";
import { HomeFirstSteps } from "./home-first-steps";
import { HomeRecent } from "./home-recent";
import { HomeTemplates } from "./home-templates";
import type { HomeShape } from "./home-shape";
import { HomeTiles } from "./home-tiles";
import { useHomeData } from "./use-home-data";

/** The builder's start page: what exists, what needs attention, where to begin. Every block shows only what the person may read. */
/** `shape`: what the last load of this workspace showed (from a cookie), or null on the first. */
export function HomePage({ shape = null }: { shape?: HomeShape | null }) {
  const data = useHomeData();
  const [creating, setCreating] = React.useState(false);
  const [fromTemplate, setFromTemplate] = React.useState<{ open: boolean; id?: string }>({ open: false });
  // what had focus when a dialog opened; a header action opened from More is gone by the time the dialog closes
  const opener = React.useRef<HTMLElement | null>(null);
  const remember = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  // Neither dialog has a trigger of its own, so Radix has nowhere to return focus: do it here, on the element that opened it (More when that was a menu item that is gone).
  const closeFocus = (e: Event) => {
    e.preventDefault();
    const back = opener.current;
    opener.current = null;
    (back?.isConnected ? back : document.querySelector<HTMLElement>('[data-testid="toolbar-more"]'))?.focus({ preventScroll: true });
  };

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Home" }]}
        actionItems={
          data.canCreate
            ? [
                {
                  id: "from-template",
                  priority: 2,
                  label: "From template",
                  icon: <FileStackIcon />,
                  onSelect: () => (remember(), setFromTemplate({ open: true })),
                  content: (
                    <Button size="sm" variant="outline" onClick={() => (remember(), setFromTemplate({ open: true }))}>
                      <FileStackIcon />
                      From template
                    </Button>
                  ),
                },
                {
                  id: "new-workflow",
                  priority: 1,
                  label: "New workflow",
                  icon: <PlusIcon />,
                  onSelect: () => (remember(), setCreating(true)),
                  content: (
                    <Button size="sm" onClick={() => (remember(), setCreating(true))}>
                      <PlusIcon />
                      New workflow
                    </Button>
                  ),
                },
              ]
            : undefined
        }
      />
      <div className="space-y-6 p-4">
        <HomeTiles data={data} />
        <HomeAttention data={data} shape={shape} />
        <HomeTemplates data={data} shape={shape} onPick={(id) => (remember(), setFromTemplate({ open: true, id }))} onNew={() => (remember(), setCreating(true))} />
        <HomeFirstSteps data={data} shape={shape} />
        <HomeRecent data={data} />
      </div>
      {data.canCreate && (
        <>
          <CreateWorkflowDialog open={creating} onOpenChange={setCreating} onCloseAutoFocus={closeFocus} />
          <NewFromTemplateDialog key={fromTemplate.id ?? "none"} open={fromTemplate.open} onOpenChange={(open) => setFromTemplate((f) => ({ ...f, open }))} onCloseAutoFocus={closeFocus} initialTemplateId={fromTemplate.id} />
        </>
      )}
    </>
  );
}
