"use client";

import * as React from "react";
import { SendIcon } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import type { CommentDTO, CreateCommentRequest } from "@wb/types";
import { activeMention, collabErrorMessage, insertMention, mentionsIn } from "@wb/core/record/collab";
import { usePlatform } from "@wb/core/platform/react";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";
import { UserAvatar } from "@wb/ui/blocks/user-avatar";
import { cn } from "@wb/ui/lib/utils";
import { useInvalidateRow, useMembers } from "./collab-data";

const MAX_SUGGESTIONS = 8;

// below lg: the width where an idle composer collapses to one line
const PHONE = "(max-width: 1023.98px)";
const subscribePhone = (cb: () => void) => {
  const mq = window.matchMedia(PHONE);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};

/**
 * The sticky composer of the record page: a comment, or with `kind="note"` a note (title + body). Typing `@` opens a
 * picker of active members (Arrow keys move, Enter or Tab picks, Escape closes); the request carries the user ids of
 * the people still named in the text. Ctrl/Cmd+Enter sends.
 */
export function Composer({ tableId, rowId, kind, hidden = false }: { tableId: string; rowId: string; kind: "comment" | "note"; hidden?: boolean }) {
  const platform = usePlatform();
  const invalidate = useInvalidateRow(tableId, rowId);
  const { active } = useMembers();
  const [text, setText] = React.useState("");
  const textRef = React.useRef("");
  React.useEffect(() => {
    textRef.current = text;
  }, [text]);
  const [title, setTitle] = React.useState("");
  const [picked, setPicked] = React.useState<{ userId: string; name: string }[]>([]);
  const [caret, setCaret] = React.useState(0);
  const [dismissedAt, setDismissedAt] = React.useState<number | null>(null);
  const [index, setIndex] = React.useState(0);
  const [error, setError] = React.useState<string | null>(null);
  const [focused, setFocused] = React.useState(false);
  const area = React.useRef<HTMLTextAreaElement>(null);
  const listId = React.useId();

  const token = activeMention(text, caret);
  const suggestions = React.useMemo(() => {
    if (!token || dismissedAt === token.start) return [];
    const q = token.query.toLowerCase();
    return active.filter((m) => !q || m.fullName.toLowerCase().includes(q) || m.email.toLowerCase().includes(q)).slice(0, MAX_SUGGESTIONS);
  }, [token, dismissedAt, active]);
  const open = suggestions.length > 0;
  const activeIndex = Math.min(index, Math.max(suggestions.length - 1, 0));

  const send = useMutation({
    mutationFn: (req: CreateCommentRequest) => platform.post<CommentDTO>(`/v1/tables/${tableId}/rows/${rowId}/comments`, req),
    onSuccess: (_d, req) => {
      // keep anything typed while the send was in flight
      if (textRef.current.trim() !== req.body) {
        void invalidate();
        return;
      }
      setText("");
      setTitle("");
      setPicked([]);
      setCaret(0);
      void invalidate();
    },
    onError: (err) => setError(collabErrorMessage(err)),
  });

  const submit = () => {
    if (send.isPending) return;
    setError(null);
    const body = text.trim();
    if (!body) {
      setError("Write something first: this cannot be empty.");
      return;
    }
    const req: CreateCommentRequest = { kind, body, mentions: mentionsIn(body, picked) };
    if (kind === "note" && title.trim()) req.title = title.trim();
    send.mutate(req);
  };

  const pick = (i: number) => {
    const m = suggestions[i];
    if (!m || !token) return;
    const name = m.fullName || m.email;
    const next = insertMention(text, token.start, caret, name);
    setText(next.text);
    setCaret(next.caret);
    setPicked((p) => [...p, { userId: m.userId, name }]);
    setIndex(0);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setIndex((activeIndex + (e.key === "ArrowDown" ? 1 : -1) + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(activeIndex);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setDismissedAt(token?.start ?? null);
        return;
      }
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
  };

  // on a phone an idle composer is one line, so the keyboard and the list keep the room; it opens on focus or a draft
  const compact = !focused && !text && !title && !error && !send.isPending;
  const phone = React.useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE).matches, () => false);
  const noun = kind === "note" ? "note" : "comment";
  const titleId = React.useId();
  return (
    <form
      className={cn("sticky bottom-0 space-y-2 border-t bg-background p-3", compact && "max-lg:space-y-0")}
      aria-label={`New ${noun}`}
      hidden={hidden}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {kind === "note" && (
        <div className={cn("space-y-1", compact && "max-lg:hidden")}>
          <label htmlFor={titleId} className="text-xs font-medium text-muted-foreground">Note title</label>
          <Input id={titleId} placeholder="A short title" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
      )}
      <div className="relative">
        <Textarea
          ref={area}
          aria-label={kind === "note" ? "Note body" : "Comment"}
          placeholder={kind === "note" ? "Write a note…" : compact && phone ? "Add a comment…" : "Write a comment… type @ to mention someone"}
          className={cn("min-h-20", compact && "max-lg:min-h-10")}
          value={text}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
            setCaret(e.target.selectionStart);
            setDismissedAt(null);
            setIndex(0);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
        />
        {open && (
          <ul id={listId} role="listbox" aria-label="Mention someone" className="absolute bottom-full left-0 z-20 mb-1 max-h-56 w-72 overflow-auto rounded-md border bg-popover p-1 shadow-md">
            {suggestions.map((m, i) => (
              <li
                key={m.userId}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                className={cn("flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm", i === activeIndex && "bg-accent")}
                onMouseDown={(e) => {
                  e.preventDefault(); // keep the textarea focused
                  pick(i);
                }}
              >
                <UserAvatar user={{ id: m.userId, full_name: m.fullName, avatar_url: m.avatarUrl }} size={18} />
                <span className="truncate">{m.fullName || m.email}</span>
                <span className="ml-auto truncate text-xs text-muted-foreground">{m.email}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className={cn("flex items-center justify-between gap-2", compact && "max-lg:h-0 max-lg:overflow-hidden")}>
        <p role="alert" className="min-h-4 text-xs text-destructive">
          {error}
        </p>
        <Button type="submit" size="sm" disabled={send.isPending} className={cn(compact && "max-lg:hidden")}>
          <SendIcon /> {kind === "note" ? "Add note" : "Comment"}
        </Button>
      </div>
    </form>
  );
}
