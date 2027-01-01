// Pure logic of the record page's collaboration UI (tabs from the URL hash, edit collapsing across pages, @ mention
// tokens, upload validation, API error texts). Kept free of React so `node --test` covers it.
import { FILE_LIMITS, isMimeAllowed, PlatformHttpError, type ActivityItem } from "@wb/types";

export type RecordTab = "activity" | "comments" | "notes" | "attachments";
export const RECORD_TABS: readonly RecordTab[] = ["activity", "comments", "notes", "attachments"];

/** The tab named by `location.hash` (`#comments`, …); anything else is Activity. */
export function tabFromHash(hash: string): RecordTab {
  const name = hash.startsWith("#") ? hash.slice(1) : hash;
  return RECORD_TABS.find((t) => t === name) ?? "activity";
}

export const hashForTab = (tab: RecordTab): string => `#${tab}`;

type Change = { column: string; old?: unknown; new?: unknown };

/** Same window as the server's page-local collapse (P): a run of one person's edits spans at most 15 minutes. */
export const COLLAPSE_WINDOW_MS = 15 * 60 * 1000;

/**
 * Merges adjacent `edit` items by the same (non-null) person with the same origin into one, keeping the newest item's id
 * and time, the oldest `old` and the newest `new` per column. The server already does this within a page; running it
 * over the concatenated pages joins runs that a page boundary split. Items are newest first. A merge that would cancel
 * out (A -> B -> A) is not made, so nothing is hidden.
 */
export function collapseEdits(items: ActivityItem[]): ActivityItem[] {
  const out: ActivityItem[] = [];
  for (const it of items) {
    const prev = out[out.length - 1];
    if (
      prev && prev.kind === "edit" && it.kind === "edit" && prev.actorId !== null && prev.actorId === it.actorId &&
      prev.data.origin === it.data.origin && Date.parse(prev.at) - Date.parse(it.at) <= COLLAPSE_WINDOW_MS
    ) {
      const merged = new Map<string, Change>();
      for (const c of (it.data.changes as Change[] | undefined) ?? []) merged.set(c.column, { ...c });
      for (const c of (prev.data.changes as Change[] | undefined) ?? []) {
        const m = merged.get(c.column);
        merged.set(c.column, m ? { column: c.column, old: m.old, new: c.new } : { ...c });
      }
      const changes = [...merged.values()].filter((c) => JSON.stringify(c.old) !== JSON.stringify(c.new));
      if (changes.length > 0) {
        out[out.length - 1] = { ...prev, data: { ...prev.data, changes } };
        continue;
      }
    }
    out.push(it);
  }
  return out;
}

/**
 * The feed as a subject who cannot see some columns would read it (view as): changes to a `hidden` column lose their
 * label and old/new values, and an edit left with no visible change is dropped. Other entries (created, comments...) stay.
 */
export function restrictActivityToColumns(items: ActivityItem[], columns: Record<string, string>): ActivityItem[] {
  const out: ActivityItem[] = [];
  for (const it of items) {
    if ((it.kind === "edit" || it.kind === "inflow" || it.kind === "workflow_write") && Array.isArray(it.data.changes)) {
      const changes = (it.data.changes as Change[]).filter((c) => columns[c.column] !== "hidden");
      if (changes.length === 0) continue;
      out.push({ ...it, data: { ...it.data, changes } });
    } else out.push(it);
  }
  return out;
}

/** The `@query` being typed right before `caret`, or null. An `@` inside a word (an email) is not a mention. */
export function activeMention(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { start: caret - m[2].length - 1, query: m[2] };
}

/** Replaces the `@query` token (`start`..`caret`) with `@name ` and returns the new text and caret. */
export function insertMention(text: string, start: number, caret: number, name: string): { text: string; caret: number } {
  const rest = text.slice(caret);
  const gap = /^\s/.test(rest) ? "" : " ";
  const head = `${text.slice(0, start)}@${name}`;
  return { text: `${head}${gap}${rest}`, caret: head.length + 1 };
}

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);

/** User ids of the picked people whose `@name` is still in the body (each once, in order of appearance). */
export function mentionsIn(body: string, picked: readonly { userId: string; name: string }[]): string[] {
  const found: { userId: string; at: number }[] = [];
  for (const p of picked) {
    if (found.some((f) => f.userId === p.userId)) continue;
    const needle = `@${p.name}`;
    for (let from = 0; ; ) {
      const at = body.indexOf(needle, from);
      if (at < 0) break;
      if (!isWordChar(body[at + needle.length]) && !isWordChar(body[at - 1])) {
        found.push({ userId: p.userId, at });
        break;
      }
      from = at + 1;
    }
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.userId);
}

const MB = 1024 * 1024;

/** Why `file` cannot be attached (checked before any request), or null. Mirrors the server's `FILE_LIMITS`. */
export function validateUpload(file: { name: string; size: number; type: string }): string | null {
  if (file.size === 0) return "This file is empty.";
  if (file.size > FILE_LIMITS.maxBytes) return `This file is over ${FILE_LIMITS.maxBytes / MB} MB.`;
  if (file.name.length > FILE_LIMITS.maxName) return `File names can be at most ${FILE_LIMITS.maxName} characters.`;
  if (!isMimeAllowed(file.type, file.name)) return "This file type is not allowed.";
  return null;
}

const MESSAGES: Record<string, string> = {
  empty_body: "Write something first: this cannot be empty.",
  too_long: "That is too long. Shorten it and try again.",
  file_too_large: `This file is over ${FILE_LIMITS.maxBytes / MB} MB.`,
  mime_not_allowed: "This file type is not allowed.",
  not_active_member: "Only active members can be mentioned or assigned.",
  not_author: "Only the author can do that.",
  not_uploader: "Only the uploader (or an admin) can delete this file.",
};

/** A clear inline message for a failed collaboration call. */
export function collabErrorMessage(err: unknown): string {
  // `not_author` covers several actions (edit, delete, pin): the server's own message says which, ours is the fallback
  if (err instanceof PlatformHttpError) return (err.code === "not_author" && err.message ? err.message : MESSAGES[err.code]) ?? err.message;
  return "Something went wrong. Try again.";
}

/**
 * Splits `text` into plain and `@name` parts. Names are tried longest first and a match needs a word boundary on both
 * sides, so `@Al` never highlights inside `@Alice` (or `x@Alice`).
 */
export function mentionSegments(text: string, names: readonly string[]): { text: string; mention: boolean }[] {
  const sorted = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length);
  const out: { text: string; mention: boolean }[] = [];
  let plain = "";
  let i = 0;
  while (i < text.length) {
    let hit: string | undefined;
    if (text[i] === "@" && !isWordChar(text[i - 1])) {
      hit = sorted.find((n) => text.startsWith(`@${n}`, i) && !isWordChar(text[i + n.length + 1]));
    }
    if (hit !== undefined) {
      if (plain) out.push({ text: plain, mention: false });
      plain = "";
      out.push({ text: `@${hit}`, mention: true });
      i += hit.length + 1;
    } else {
      plain += text[i++];
    }
  }
  if (plain) out.push({ text: plain, mention: false });
  return out;
}

/**
 * Serializes full-replace saves: at most one `send` in flight; while it runs only the latest requested value is kept and
 * sent right after, so the last value requested is always the last one the server sees. `onSettled(pendingLeft)` runs
 * after each send; `pendingLeft` is false only when nothing more is queued. Errors go to `onError` and the queue goes on.
 */
export function createLatestSaver<T>(
  send: (value: T) => Promise<unknown>,
  hooks: { onError?: (err: unknown) => void; onSettled?: (queued: boolean) => void | Promise<void> } = {},
): (value: T) => void {
  let running = false;
  let queued: { value: T } | null = null;
  const run = async (first: T) => {
    running = true;
    let next: { value: T } | null = { value: first };
    while (next) {
      queued = null;
      try {
        await send(next.value);
      } catch (err) {
        hooks.onError?.(err);
      }
      next = queued;
      await hooks.onSettled?.(next !== null);
      // A value requested while onSettled was awaiting (e.g. a refetch) would otherwise be dropped.
      if (!next) next = queued;
    }
    running = false;
  };
  return (value) => {
    if (running) queued = { value };
    else void run(value);
  };
}
