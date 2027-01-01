"use client";

import * as React from "react";
import { MessageSquareIcon, PencilIcon, StickyNoteIcon } from "lucide-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { CommentDTO } from "@wb/types";
import { collabErrorMessage, mentionSegments, mentionsIn } from "@wb/core/record/collab";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid/keys";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Textarea } from "@wb/ui/components/textarea";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { UserAvatar } from "@wb/ui/blocks/user-avatar";
import { useOps } from "@/components/ops-context";
import { ConfirmDelete } from "./confirm-delete";
import { useInvalidateRow, useMembers } from "./collab-data";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { formatDateTime } from "@wb/core/format";

/** The live (not deleted) comments or notes of a row; the tab body and the tab's count share this query. */
export function useComments(tableId: string, rowId: string, kind: "comment" | "note") {
  const platform = usePlatform();
  const q = useQuery({
    queryKey: tk.comments(tableId, rowId, kind),
    queryFn: () => platform.get<CommentDTO[]>(`/v1/tables/${tableId}/rows/${rowId}/comments`, { kind }),
  });
  return { q, items: (q.data ?? []).filter((c) => !c.deleted) };
}

/** Comments (`kind="comment"`) or notes (`kind="note"`, with a title) of one row, newest first (`GET …/comments?kind=`). */
export function CommentsTab({ tableId, rowId, kind, readOnly = false }: { tableId: string; rowId: string; kind: "comment" | "note"; readOnly?: boolean }) {
  const { q, items } = useComments(tableId, rowId, kind);
  const Icon = kind === "note" ? StickyNoteIcon : MessageSquareIcon;
  if (q.isPending) return <Skeleton className="m-3 h-20" />;
  if (q.isError) return <p role="alert" className="p-3 text-sm text-destructive">{collabErrorMessage(q.error)}</p>;
  if (items.length === 0) {
    return <EmptyState icon={<Icon />} title={kind === "note" ? "No notes yet" : "No comments yet"} description={kind === "note" ? "Notes keep longer context with a title." : "Start the conversation below. Type @ to mention a teammate."} />;
  }
  return (
    <ul className="divide-y" aria-label={kind === "note" ? "Notes" : "Comments"}>
      {items.map((c) => (
        <li key={c.id}>
          <CommentCard comment={c} tableId={tableId} rowId={rowId} readOnly={readOnly} />
        </li>
      ))}
    </ul>
  );
}

/** A comment or note: author, time, text with the mentioned names highlighted; the author can edit, the author or an admin can delete. */
function CommentCard({ comment, tableId, rowId, readOnly = false }: { comment: CommentDTO; tableId: string; rowId: string; readOnly?: boolean }) {
  const platform = usePlatform();
  const { userId, role } = useOps();
  const { nameOf, all, active } = useMembers();
  const invalidate = useInvalidateRow(tableId, rowId);
  const [editing, setEditing] = React.useState(false);
  const [body, setBody] = React.useState(comment.body);
  const [title, setTitle] = React.useState(comment.title ?? "");
  const [error, setError] = React.useState<string | null>(null);
  const mine = !readOnly && comment.authorId === userId;
  const canDelete = !readOnly && (mine || role === "owner" || role === "admin");
  const done = { onSuccess: () => void invalidate(), onError: (err: unknown) => setError(collabErrorMessage(err)) };
  const save = useMutation({
    mutationFn: () => platform.patch<CommentDTO>(`/v1/comments/${comment.id}`, {
      body: body.trim(),
      // Omitted `mentions` means unchanged on the server, so recompute them: people still @-named in the new text.
      mentions: mentionsIn(body.trim(), active.map((m) => ({ userId: m.userId, name: m.fullName || m.email }))),
      ...(comment.kind === "note" ? { title: title.trim() } : {}) }),
    onSuccess: () => {
      setEditing(false);
      void invalidate();
    },
    onError: done.onError,
  });
  const remove = useMutation({ mutationFn: () => platform.del(`/v1/comments/${comment.id}`), ...done });
  const mentioned = comment.mentions.map((id) => all.find((m) => m.userId === id)?.fullName).filter((n): n is string => !!n);

  return (
    <article className="space-y-1 px-3 py-3" data-testid="comment-card" aria-label={`${comment.kind === "note" ? "Note" : "Comment"} by ${nameOf(comment.authorId)}`}>
      <header className="flex items-center gap-2 text-sm">
        <UserAvatar user={{ id: comment.authorId, full_name: nameOf(comment.authorId) }} size={20} />
        <span className="font-medium">{nameOf(comment.authorId)}</span>
        <time dateTime={comment.createdAt} title={formatDateTime(comment.createdAt)} className="text-xs text-muted-foreground">
          {formatDateTime(comment.createdAt)}
        </time>
        {comment.editedAt && <span className="text-xs text-muted-foreground">(edited)</span>}
        <span className="ml-auto flex gap-1">
          {mine && !editing && (
            <Button type="button" variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={`Edit ${comment.kind} by ${nameOf(comment.authorId)}`} onClick={() => setEditing(true)}>
              <PencilIcon />
            </Button>
          )}
          {canDelete && (
            <ConfirmDelete
              label={`Delete ${comment.kind} by ${nameOf(comment.authorId)}`}
              title={`Delete this ${comment.kind}?`}
              description={`The ${comment.kind} by ${nameOf(comment.authorId)} will be removed for everyone. This cannot be undone.`}
              disabled={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
        </span>
      </header>
      {editing ? (
        <div className="space-y-2">
          {comment.kind === "note" && <Input aria-label="Note title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />}
          <Textarea aria-label="Edit text" value={body} onChange={(e) => setBody(e.target.value)} />
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={save.isPending} onClick={() => save.mutate()}>
              Save
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setEditing(false); setBody(comment.body); setTitle(comment.title ?? ""); setError(null); }}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          {comment.title && <h3 className={sectionTitleClass}>{comment.title}</h3>}
          <MentionedText text={comment.body} names={mentioned} />
        </>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </article>
  );
}

/** Text with the `@name` of every mentioned person in bold; everything else is plain text (never HTML). */
export function MentionedText({ text, names }: { text: string; names: string[] }) {
  const parts = React.useMemo(() => mentionSegments(text, names), [text, names]);
  return (
    <p className="whitespace-pre-wrap break-words text-sm">
      {parts.map((p, i) => (p.mention ? <strong key={i} className="font-semibold text-primary">{p.text}</strong> : <React.Fragment key={i}>{p.text}</React.Fragment>))}
    </p>
  );
}
