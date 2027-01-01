"use client";

import * as React from "react";
import Link from "next/link";
import { useMembers } from "@wb/core/table-grid/use-table-query";
import { RelTime } from "@/components/runs/rel-time";
import { recentRow } from "./home-model";
import { HomeBlock } from "./home-block";
import type { HomeData } from "./use-home-data";
import { useWorkspace } from "@/lib/workspace";

/** A key such as `onboarding_approval_rule` wraps after an underscore on a phone, not in the middle of a word. */
function breakAfterUnderscores(name: string) {
  return name.split(/(?<=_)/).map((part, i) => (
    <React.Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </React.Fragment>
  ));
}

/**
 * The last five audit entries: what, on what, who, when, each a link (to the thing when it has a page, else to the audit log).
 * Only for a person with `view_audit`. The entry carries an actor id, not a name: the name comes from the member list, which needs
 * `manage_members`; without it the first characters of the id show, and no actor reads "System".
 */
export function HomeRecent({ data }: { data: HomeData }) {
  const { base, wsId, can } = useWorkspace();
  const members = useMembers(wsId, { enabled: data.canAudit && can("manage_members") });
  if (!data.canAudit) return null;
  const names = new Map((members.data ?? []).map((m) => [m.userId, m.fullName || m.email]));
  const items = data.audit.data?.items ?? [];
  const access = { pages: data.allowed, workflowIds: new Set((data.workflows.data ?? []).map((w) => w.id)) };
  return (
    <HomeBlock id="recent" title="Recent changes" query={data.audit} skeleton="h-24">
      {items.length === 0 ? (
        <p className="rounded-lg border bg-card px-4 py-3 text-sm text-muted-foreground">Nothing has changed yet.</p>
      ) : (
        <ul className="divide-y rounded-lg border bg-card">
          {items.map((e) => {
            const r = recentRow(e, names, access);
            return (
              <li key={e.id}>
                <Link href={`${base}/${r.href}`} className="flex flex-col gap-0.5 px-4 py-2 text-sm pointer-coarse:min-h-11 outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring sm:flex-row sm:items-center sm:gap-3">
                  {/* a phone has two lines: what happened and the whole name (wrapping), then who and when; from sm up it is one line where the phrase gives way to the name */}
                  <span className="min-w-0 break-words sm:flex sm:flex-1 sm:gap-1">
                    <span className="sm:shrink-0">{r.what}</span>
                    {r.on && (
                      <>
                        {/* the phone line wraps after underscores; from sm up the name is the one truncating span it always was (a <wbr> inside it would let it wrap) */}
                        <span className="font-medium sm:hidden">{" "}{breakAfterUnderscores(r.on)}</span>
                        <span title={r.on} className="hidden font-medium sm:block sm:min-w-[6ch] sm:truncate">{r.on}</span>
                      </>
                    )}
                  </span>
                  <span className="flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground sm:contents sm:text-sm">
                    <span className="min-w-0 truncate sm:max-w-[40%] sm:shrink-0">
                      <span className="hidden sm:inline">· </span>
                      {r.who}
                    </span>
                    <span aria-hidden className="sm:hidden">·</span>
                    <span className="shrink-0 text-xs">
                      <RelTime iso={e.createdAt} />
                    </span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </HomeBlock>
  );
}
