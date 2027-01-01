"use client";

import * as React from "react";
import type { RowDetailDTO } from "@wb/types";
import { hashForTab, RECORD_TABS, tabFromHash, type RecordTab } from "@wb/core/record/collab";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { ActivityFeed } from "./activity-feed";
import { AttachmentsTab } from "./attachments-tab";
import { CommentsTab, useComments } from "./comments-tab";
import { Composer } from "./composer";

export const TAB_LABELS: Record<RecordTab, string> = { activity: "Activity", comments: "Comments", notes: "Notes", attachments: "Attachments" };

// `hashchange` covers the address bar, links and Back/Forward; the router's own hash-only navigations (a notification
// link to this very page) use pushState/replaceState, which fire nothing, so those two announce themselves here.
const URL_EVENT = "wb:urlchange";
let patchCount = 0;
let restore: (() => void) | null = null;
function announceHistoryChanges(): () => void {
  if (patchCount++ === 0) {
    const { pushState, replaceState } = window.history;
    const wrap = (fn: typeof pushState): typeof pushState =>
      function (this: History, ...args) {
        fn.apply(this, args);
        queueMicrotask(() => window.dispatchEvent(new Event(URL_EVENT)));
      };
    const wrappedPush = wrap(pushState);
    const wrappedReplace = wrap(replaceState);
    window.history.pushState = wrappedPush;
    window.history.replaceState = wrappedReplace;
    restore = () => {
      // Only undo our own wrapper: if Next (or anything else) patched history on top of it meanwhile, leave theirs alone.
      if (window.history.pushState === wrappedPush) window.history.pushState = pushState;
      if (window.history.replaceState === wrappedReplace) window.history.replaceState = replaceState;
    };
  }
  return () => {
    if (--patchCount === 0) restore?.();
  };
}

export const subscribeHash = (cb: () => void) => {
  const stop = announceHistoryChanges();
  window.addEventListener("hashchange", cb);
  window.addEventListener(URL_EVENT, cb);
  return () => {
    window.removeEventListener("hashchange", cb);
    window.removeEventListener(URL_EVENT, cb);
    stop();
  };
};
const readHash = () => window.location.hash;

/** Choosing a tab writes its hash. */
export function writeTabHash(tab: RecordTab): void {
  window.location.hash = hashForTab(tab);
}

/** Choosing Details (the record page's narrow tab with no hash of its own) clears the hash, so a later link to `#comments` is a change again. */
export function clearTabHash(): void {
  history.replaceState(history.state, "", window.location.pathname + window.location.search);
}

/**
 * The tab named by the URL hash. Reading goes through `hashchange`, so opening `…#notes` while on the page (a link, the
 * address bar, Back) switches tabs without a reload; choosing a tab writes the hash.
 */
function useHashTab(): [RecordTab, (tab: RecordTab) => void] {
  const hash = React.useSyncExternalStore(subscribeHash, readHash, () => "");
  return [tabFromHash(hash), writeTabHash];
}

/** The counts shown on the tabs (not Activity): "Comments 3" at a glance. */
export function useTabCounts(tableId: string, rowId: string, detail: RowDetailDTO): Partial<Record<RecordTab, number>> {
  return {
    comments: useComments(tableId, rowId, "comment").items.length,
    notes: useComments(tableId, rowId, "note").items.length,
    attachments: detail.attachments.length,
  };
}

/**
 * Activity, Comments, Notes and Attachments with the sticky composer under the text tabs. Below `lg` its own tab row is
 * hidden: the record page's row of five tabs picks the tab, by writing the same URL hash.
 */
export function CollabPanel({ tableId, rowId, detail, readOnly = false, previewColumns }: { tableId: string; rowId: string; detail: RowDetailDTO; readOnly?: boolean; previewColumns?: Record<string, string> }) {
  const [tab, setTab] = useHashTab();
  const canComment = !readOnly && detail.access.actions.includes("comment");
  const canEdit = !readOnly && detail.access.actions.includes("edit");
  const counts = useTabCounts(tableId, rowId, detail);
  const panes: Record<RecordTab, React.ReactNode> = {
    activity: <ActivityFeed tableId={tableId} rowId={rowId} columns={detail.columns} previewColumns={previewColumns} />,
    comments: <CommentsTab tableId={tableId} rowId={rowId} kind="comment" readOnly={readOnly} />,
    notes: <CommentsTab tableId={tableId} rowId={rowId} kind="note" readOnly={readOnly} />,
    attachments: <AttachmentsTab tableId={tableId} rowId={rowId} attachments={detail.attachments} canEdit={canEdit} readOnly={readOnly} />,
  };
  return (
    <Tabs value={tab} onValueChange={(v) => setTab(v as RecordTab)} className="min-h-0 flex-1 gap-0">
      <TabsList variant="line" aria-label="Record collaboration" className="w-full justify-start border-b px-3 max-lg:hidden">
        {RECORD_TABS.map((t) => (
          <TabsTrigger key={t} value={t}>
            {TAB_LABELS[t]}
            {!!counts[t] && <span className="ml-1 text-muted-foreground">{counts[t]}</span>}
          </TabsTrigger>
        ))}
      </TabsList>
      {RECORD_TABS.map((t) => (
        <TabsContent key={t} value={t} className="relative min-h-0 flex-1 overflow-auto">
          {panes[t]}
        </TabsContent>
      ))}
      {/* Both composers stay mounted (the inactive one hidden), so a draft and its picked mentions survive tab switches. */}
      {canComment && (
        <>
          <Composer tableId={tableId} rowId={rowId} kind="comment" hidden={tab === "attachments" || tab === "notes"} />
          <Composer tableId={tableId} rowId={rowId} kind="note" hidden={tab !== "notes"} />
        </>
      )}
    </Tabs>
  );
}
