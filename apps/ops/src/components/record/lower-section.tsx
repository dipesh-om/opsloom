"use client";

import * as React from "react";
import { ChevronRightIcon } from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import { sectionTitleClass } from "@wb/ui/lib/typography";

/**
 * One of the record page's lower sections (Workflows, Links to, Related records, Workflow runs, Change history). It always
 * starts closed: a header row (a real button, `aria-expanded` and `aria-controls`; Enter and Space work as on any button) and
 * nothing else. The children are not mounted until it is opened, so a closed section makes no request; once opened they
 * stay as they were (their queries stay cached). Nothing is remembered: the next page open starts closed again.
 */
export function LowerSection({ title, testId, className, children }: { title: string; testId?: string; className?: string; children: React.ReactNode }) {
  const [open, setOpen] = React.useState(false);
  const bodyId = React.useId();
  return (
    <section aria-label={title} data-testid={testId} className={cn("space-y-2", className)}>
      <h2 className={sectionTitleClass}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((o) => !o)}
          className="flex min-h-6 w-full items-center gap-1 rounded-sm text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring pointer-coarse:min-h-11"
        >
          <ChevronRightIcon aria-hidden className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} />
          {title}
        </button>
      </h2>
      <div id={bodyId} hidden={!open} className="space-y-2">
        {open && children}
      </div>
    </section>
  );
}
