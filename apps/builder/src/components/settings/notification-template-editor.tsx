"use client";

// Create or edit one template. The editor works on the draft (or, when there is none, on a copy of the latest version that
// becomes the next draft on save). Publishing freezes the draft; the previous published version is retired. A preview
// renders the saved draft on the server with sample values, so what you see is what a send would produce.
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { PlusIcon } from "lucide-react";
import { formatDateTime } from "@wb/core/format";
import { PlatformHttpError, TemplateChannelEnum, type NotificationTemplateCreate, type NotificationTemplateDetail, type TemplateChannel, type TemplateRenderResult, type TemplateVersion } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Textarea } from "@wb/ui/components/textarea";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Field } from "@wb/ui/blocks/field";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { CHANNEL_LABEL, draftError, extractTokens, insertToken, isEdited, previewValues, tokenError } from "./notifications-view";
import { useLock } from "./use-lock";

type Focus = "subject" | "body";
/** The server field names that have an input in the editor to show their message. */
const FIELDS = ["name", "key", "locale", "subject", "body"];

export function TemplateEditor({ templateId, onClose, onCreated }: { templateId: string | null; onClose: () => void; onCreated: (id: string) => void }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const confirm = useConfirm();
  // the body keeps this current; closing by Escape, the overlay or Close asks first when it holds unsaved edits
  const unsavedRef = React.useRef(false);
  const requestClose = async () => {
    if (!unsavedRef.current || (await confirm({ title: "Discard your changes?", description: "What you typed has not been saved.", confirmLabel: "Discard", destructive: true }))) onClose();
  };
  const detail = useQuery({
    queryKey: qk.notificationTemplate(wsId, templateId ?? ""),
    enabled: !!templateId,
    queryFn: () => platform.get<NotificationTemplateDetail>(`/v1/workspaces/${wsId}/notification-templates/${templateId}`),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && void requestClose()}>
      <DialogContent size="lg" className="min-w-0 sm:max-w-3xl [&>*]:min-w-0">
        {!templateId ? (
          <EditorBody template={null} onClose={onClose} onRequestClose={() => void requestClose()} unsavedRef={unsavedRef} onCreated={onCreated} />
        ) : detail.isPending ? (
          <>
            <DialogHeader>
              <DialogTitle>Template</DialogTitle>
              <DialogDescription>Loading...</DialogDescription>
            </DialogHeader>
            <Skeleton className="h-40 w-full" />
          </>
        ) : detail.isError ? (
          <>
            <DialogHeader>
              <DialogTitle>Template</DialogTitle>
              <DialogDescription>{describeError(detail.error).title}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => void requestClose()}>
                Close
              </Button>
            </DialogFooter>
          </>
        ) : (
          <EditorBody template={detail.data} onClose={onClose} onRequestClose={() => void requestClose()} unsavedRef={unsavedRef} onCreated={onCreated} />
        )}
      </DialogContent>
    </Dialog>
  );
}

const latest = (t: NotificationTemplateDetail): TemplateVersion | undefined => t.versions.find((v) => v.status === "draft") ?? [...t.versions].sort((a, b) => b.versionNo - a.versionNo)[0];

function EditorBody({
  template,
  onClose,
  onRequestClose,
  unsavedRef,
  onCreated,
}: {
  template: NotificationTemplateDetail | null;
  onClose: () => void;
  onRequestClose: () => void;
  unsavedRef: React.RefObject<boolean>;
  onCreated: (id: string) => void;
}) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { busy, run } = useLock();
  const base = latest(template ?? ({ versions: [] } as unknown as NotificationTemplateDetail));
  const draft = template?.versions.find((v) => v.status === "draft");
  const channel: TemplateChannel = template?.channel ?? "email";

  const [newKey, setRawNewKey] = React.useState("");
  const [newName, setRawNewName] = React.useState("");
  const [newChannel, setNewChannel] = React.useState<TemplateChannel>("email");
  const [newLocale, setRawNewLocale] = React.useState("");
  const [subject, setRawSubject] = React.useState(base?.subject ?? "");
  const [body, setRawBody] = React.useState(base?.body ?? "");
  const [note, setNote] = React.useState(draft?.note ?? "");
  const [shown, setShown] = React.useState(false);
  const [server, setServer] = React.useState<Record<string, string>>({});
  // typing in a field clears the server's field errors
  const edited = <T,>(set: (v: T) => void) => (v: T) => (set(v), setServer({}));
  const setNewKey = edited(setRawNewKey);
  const setNewName = edited(setRawNewName);
  const setNewLocale = edited(setRawNewLocale);
  const setSubject = edited(setRawSubject);
  const setBody = edited(setRawBody);
  const [samples, setSamples] = React.useState<Record<string, string>>({});
  const [preview, setPreview] = React.useState<TemplateRenderResult | null>(null);
  const [extra, setExtra] = React.useState("");
  const [extraError, setExtraError] = React.useState<string | null>(null);
  const focus = React.useRef<Focus>("body");
  const subjectRef = React.useRef<HTMLInputElement>(null);
  const bodyRef = React.useRef<HTMLTextAreaElement>(null);

  const ch = template ? channel : newChannel;
  const tokens = extractTokens(ch === "email" ? subject : null, body);
  const problem = draftError(ch, ch === "email" ? subject : "", body);
  // against the open draft, or the latest version when there is none: an untouched published template is not "dirty"
  const dirty = isEdited(base, !!draft, { subject: ch === "email" ? subject : "", body, note });
  // a new template is unsaved once anything is typed; an existing one once it differs from what is stored
  const isUnsaved = template ? dirty : !!(newName || newKey || newLocale || subject || body);
  React.useEffect(() => {
    unsavedRef.current = isUnsaved;
  }, [unsavedRef, isUnsaved]);
  const everPublished = !!template && template.versions.some((v) => v.status !== "draft");

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: qk.notificationTemplates(wsId) });
    if (template) void queryClient.invalidateQueries({ queryKey: qk.notificationTemplate(wsId, template.id) });
  };

  const insert = (name: string) => {
    const useSubject = focus.current === "subject" && ch === "email";
    const el = useSubject ? subjectRef.current : bodyRef.current;
    const text = useSubject ? subject : body;
    const at = el ? [el.selectionStart ?? text.length, el.selectionEnd ?? text.length] : [text.length, text.length];
    const next = insertToken(text, at[0]!, at[1]!, name);
    (useSubject ? setSubject : setBody)(next.text);
    setPreview(null);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.caret, next.caret);
    });
  };

  const onFail = (e: unknown) => {
    const d = describeError(e);
    const fe: Record<string, string> = { ...d.fieldErrors };
    for (const i of d.issues ?? []) fe[i.path || "body"] ??= i.message;
    if (e instanceof PlatformHttpError && e.code === "duplicate_key") fe.key = d.title; // a taken (key, channel, locale), said on the key field
    setServer(fe);
    // a problem on a field with no input here (a preview `variables.x`) is still said, not swallowed
    if (Object.keys(fe).every((k) => !FIELDS.includes(k))) toast.error(Object.values(fe)[0] ?? d.title);
  };

  const save = (): Promise<NotificationTemplateDetail | undefined> =>
    run(async () => {
      setShown(true);
      if (problem) return undefined;
      try {
        const input = { subject: ch === "email" ? subject.trim() : null, body, note: note.trim() || null };
        let saved: NotificationTemplateDetail;
        if (!template) {
          const create: NotificationTemplateCreate = { key: newKey.trim(), channel: newChannel, name: newName.trim(), ...(newLocale.trim() && { locale: newLocale.trim() }), ...input };
          saved = await platform.post<NotificationTemplateDetail>(`/v1/workspaces/${wsId}/notification-templates`, create);
        } else {
          saved = await platform.put<NotificationTemplateDetail>(`/v1/workspaces/${wsId}/notification-templates/${template.id}/draft`, input);
        }
        setServer({});
        queryClient.setQueryData(qk.notificationTemplate(wsId, saved.id), saved);
        refresh();
        return saved;
      } catch (e) {
        onFail(e);
        return undefined;
      }
    });

  const createIssue = !template ? (!/^[a-z][a-z0-9_]{1,40}$/.test(newKey.trim()) ? "Use a lowercase key of 2 to 41 characters: letters, digits, underscores, starting with a letter." : !newName.trim() ? "Give the template a name." : null) : null;
  const saveClick = async () => {
    setShown(true);
    if (createIssue) return;
    const saved = await save();
    if (saved && !template) onCreated(saved.id);
    else if (saved) toast.success("Draft saved");
  };

  const publish = async () => {
    if (!template) return;
    // the draft may have changed under us (another editor, another tab): publish takes no version number, so check here first
    try {
      const fresh = await platform.get<NotificationTemplateDetail>(`/v1/workspaces/${wsId}/notification-templates/${template.id}`);
      const now = fresh.versions.find((v) => v.status === "draft");
      if ((now?.versionNo ?? null) !== (draft?.versionNo ?? null) || (now && draft && (now.body !== draft.body || (now.subject ?? "") !== (draft.subject ?? "")))) {
        toast.error("This template changed while you were editing. Reopen it and check the draft before publishing.");
        refresh();
        onClose();
        return;
      }
    } catch (e) {
      toast.error(describeError(e).title);
      return;
    }
    if (!(await confirm({ title: `Publish ${template.name}?`, description: "New sends use this version at once. The current published version is retired and its number stays recorded on messages already sent.", confirmLabel: "Publish" }))) return;
    const saved = dirty ? await save() : template;
    const d = saved?.versions.find((v) => v.status === "draft");
    if (!saved || !d) return;
    await run(async () => {
      try {
        const published = await platform.post<NotificationTemplateDetail>(`/v1/workspaces/${wsId}/notification-templates/${template.id}/publish`);
        queryClient.setQueryData(qk.notificationTemplate(wsId, template.id), published);
        refresh();
        toast.success(`Published v${published.publishedVersionNo}`);
        onClose();
      } catch (e) {
        onFail(e);
      }
    });
  };

  const showPreview = async () => {
    if (!template) return;
    // an untouched template renders the version it already has; only edits are saved (as the draft) first
    const saved = dirty ? await save() : template;
    const target = saved?.versions.find((v) => v.status === "draft") ?? (dirty ? undefined : base);
    if (!target) return;
    await run(async () => {
      try {
        setPreview(await platform.post<TemplateRenderResult>(`/v1/workspaces/${wsId}/notification-templates/${template.id}/render`, { variables: previewValues(tokens, samples), versionNo: target.versionNo }));
      } catch (e) {
        onFail(e);
      }
    });
  };

  const remove = async () => {
    if (!template) return;
    if (!(await confirm({ title: `Delete ${template.name}?`, description: "Only a template that was never published can be deleted.", confirmLabel: "Delete", destructive: true }))) return;
    await run(async () => {
      try {
        await platform.del(`/v1/workspaces/${wsId}/notification-templates/${template.id}`);
        queryClient.removeQueries({ queryKey: qk.notificationTemplate(wsId, template.id) });
        refresh();
        onClose();
      } catch (e) {
        toast.error(describeError(e).title);
        refresh();
      }
    });
  };

  const addExtra = () => {
    const name = extra.trim();
    const bad = tokenError(name);
    setExtraError(bad);
    if (bad) return;
    insert(name);
    setExtra("");
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="[overflow-wrap:anywhere]">{template ? template.name : "New template"}</DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]">
          {template ? `${template.key} · ${CHANNEL_LABEL[template.channel]} · ${template.locale}` : "Opens as draft v1. Publish it when it is ready."}
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-4">
      {!template && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required error={shown && !newName.trim() ? "Give the template a name." : server.name}>
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} disabled={busy} data-testid="template-name" />
          </Field>
          <Field label="Key" required help="Lowercase; what a send refers to." error={shown && createIssue && newName.trim() ? createIssue : server.key}>
            <Input value={newKey} onChange={(e) => setNewKey(e.target.value)} disabled={busy} className="font-mono" data-testid="template-key" />
          </Field>
          <Field label="Channel" htmlFor="template-channel">
            <Select value={newChannel} onValueChange={(v) => setNewChannel(v as TemplateChannel)} disabled={busy}>
              <SelectTrigger id="template-channel" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TemplateChannelEnum.options.map((c) => (
                  <SelectItem key={c} value={c}>
                    {CHANNEL_LABEL[c]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Locale" help="Defaults to en." error={server.locale}>
            <Input value={newLocale} onChange={(e) => setNewLocale(e.target.value)} placeholder="en" disabled={busy} />
          </Field>
        </div>
      )}
      {template && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="template-versions">
          {[...template.versions].sort((a, b) => b.versionNo - a.versionNo).map((v) => (
            <Badge key={v.id} variant="outline" className="font-normal" title={v.publishedAt ? `Published ${formatDateTime(v.publishedAt)}` : `Created ${formatDateTime(v.createdAt)}`}>
              v{v.versionNo} {v.status}
            </Badge>
          ))}
        </div>
      )}
      <div className="space-y-3">
        {ch === "email" && (
          <Field label="Subject" required error={shown && !subject.trim() ? "An email needs a subject." : server.subject}>
            <Input ref={subjectRef} value={subject} onChange={(e) => (setSubject(e.target.value), setPreview(null))} onFocus={() => (focus.current = "subject")} disabled={busy} data-testid="template-subject" />
          </Field>
        )}
        <Field label="Message" required error={shown && problem && (ch !== "email" || subject.trim()) ? problem : server.body}>
          <Textarea ref={bodyRef} rows={7} value={body} onChange={(e) => (setBody(e.target.value), setPreview(null))} onFocus={() => (focus.current = "body")} disabled={busy} className="font-mono text-sm" data-testid="template-body" />
        </Field>
        <div className="space-y-1.5" data-testid="token-picker">
          <p className="text-sm font-medium">Tokens</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {tokens.map((t) => (
              <Button key={t} type="button" variant="outline" size="xs" className="font-mono" onClick={() => insert(t)} disabled={busy}>
                {`{{${t}}}`}
              </Button>
            ))}
            {tokens.length === 0 && <span className="text-xs text-muted-foreground">None yet. Add one to insert it at the cursor.</span>}
          </div>
          <div className="flex items-start gap-1.5">
            <Field className="w-52" error={extraError ?? undefined}>
              <Input value={extra} onChange={(e) => setExtra(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addExtra())} placeholder="new_token" aria-label="New token name" className="font-mono" disabled={busy} data-testid="token-name" />
            </Field>
            <Button type="button" variant="outline" size="sm" onClick={addExtra} disabled={busy}>
              <PlusIcon />
              Insert token
            </Button>
          </div>
        </div>
        {template && (
          <Field label="Version note" help="Optional: what changed.">
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} disabled={busy} />
          </Field>
        )}
        {template && tokens.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-sm font-medium">Preview values</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {tokens.map((t) => (
                <Field key={t} label={t} className="font-mono">
                  <Input value={samples[t] ?? ""} onChange={(e) => (setSamples({ ...samples, [t]: e.target.value }), setPreview(null))} placeholder={`sample_${t}`} disabled={busy} />
                </Field>
              ))}
            </div>
          </div>
        )}
        {preview && (
          <div className="rounded-md border bg-muted/40 p-3 text-sm" data-testid="template-preview" aria-live="polite">
            {preview.subject && <p className="font-medium [overflow-wrap:anywhere]">{preview.subject}</p>}
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{preview.body}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">Rendered from v{preview.versionNo}</p>
          </div>
        )}
      </div>
      </DialogBody>
      <DialogFooter className="flex-wrap sm:justify-between">
        <div>
          {template && !everPublished && (
            <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => void remove()} disabled={busy}>
              Delete
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={onRequestClose}>
            Close
          </Button>
          {template && (
            <Button variant="outline" onClick={() => void showPreview()} disabled={busy || !!problem}>
              Preview
            </Button>
          )}
          <Button variant={template ? "outline" : "default"} onClick={() => void saveClick()} disabled={busy || (!!template && !dirty)} data-testid="template-save">
            {template ? "Save draft" : "Create draft"}
          </Button>
          {template && (
            <Button onClick={() => void publish()} disabled={busy || !!problem || (!draft && !dirty)} data-testid="template-publish">
              Publish
            </Button>
          )}
        </div>
      </DialogFooter>
    </>
  );
}
