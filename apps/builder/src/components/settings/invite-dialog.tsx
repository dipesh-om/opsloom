"use client";

// "Invite" button and dialog: emails, base role, custom roles and typed attributes; the result shows each link once
// and whether its email was sent. The unsent form is held above the dialog's unmount; the results never are.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2Icon, Loader2Icon, UserPlusIcon } from "lucide-react";
import type { AttributeDefinitionDTO, CreateInvitationResultDTO, CreateInvitationsRequest, RoleDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@wb/ui/components/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Textarea } from "@wb/ui/components/textarea";
import { Field } from "@wb/ui/blocks/field";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { attributeErrorsFrom, attributeProblem, buildAttributes } from "./attribute-values";
import { inviteEmailsError, splitEmails } from "./forms";
import { heldInvite, type InviteDraft } from "./held";
import { InviteResults } from "./invite-links";
import { grantableRoles, inviteBaseRoles, pruneRoleKeys } from "./member-rules";
import { AttributeFields } from "./shared";
import { useLock } from "./use-lock";

const EMPTY: InviteDraft = { emails: "", role: "member", roleKeys: [], attributes: {} };

export function InviteDialog({ defs, roles }: { defs: AttributeDefinitionDTO[]; roles: RoleDTO[] }) {
  const [open, setOpen] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  // Closing while the POST is in flight would lose the links in its result: stay open until it settles.
  return (
    <Dialog open={open} onOpenChange={(o) => (o || !sending) && setOpen(o)}>
      <DialogTrigger asChild>
        <Button size="sm">
          <UserPlusIcon />
          Invite
        </Button>
      </DialogTrigger>
      <DialogContent className="min-w-0 sm:max-w-lg [&>*]:min-w-0">{open && <InviteForm defs={defs} roles={roles} onDone={() => setOpen(false)} onSending={setSending} />}</DialogContent>
    </Dialog>
  );
}

function InviteForm({ defs, roles, onDone, onSending }: { defs: AttributeDefinitionDTO[]; roles: RoleDTO[]; onDone: () => void; onSending: (b: boolean) => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId, me } = useWorkspace();
  const { busy, run } = useLock();
  React.useEffect(() => {
    onSending(busy);
    return () => onSending(false);
  }, [busy, onSending]);
  const [draft, setDraft] = React.useState<InviteDraft>(() => heldInvite.get(wsId) ?? EMPTY);
  const [shown, setShown] = React.useState(false);
  // The links live only here: the dialog unmounting on close discards them.
  const [results, setResults] = React.useState<CreateInvitationResultDTO[] | null>(null);
  const [refused, setRefused] = React.useState<{ general?: string; roles?: string; emails?: string; attrs: Record<string, string> }>({ attrs: {} });
  const bases = inviteBaseRoles(me);
  const unsaved = draft.emails.trim() !== "" || draft.roleKeys.length > 0 || Object.values(draft.attributes).some((v) => v !== undefined && v !== "");
  React.useEffect(() => {
    if (!results) heldInvite.hold(wsId, unsaved, draft);
  }, [wsId, unsaved, draft, results]);

  const localAttr: Record<string, string> = {};
  for (const d of defs) {
    const v = draft.attributes[d.key];
    const p = v === undefined || v === "" ? null : attributeProblem(d, v);
    if (p) localAttr[d.key] = p;
  }
  const emailsError = shown ? inviteEmailsError(draft.emails) : null;
  const edit = (patch: Partial<InviteDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setRefused({ attrs: {} });
  };
  const grantable = React.useMemo(() => grantableRoles(roles, me), [roles, me]);
  const roleOptions = grantable.map((r) => ({ key: r.key, name: r.name, is_system: false, description: r.description }));
  // A held (or carried-over) role the caller can no longer grant would be refused: drop it once the roles are known.
  if (roles.length > 0) {
    const kept = pruneRoleKeys(draft.roleKeys, grantable);
    if (kept.length !== draft.roleKeys.length) setDraft({ ...draft, roleKeys: kept }); // re-seed during render
  }

  const send = () =>
    run(async () => {
      setShown(true);
      if (inviteEmailsError(draft.emails) || Object.keys(localAttr).length > 0) return;
      const body: CreateInvitationsRequest = {
        emails: splitEmails(draft.emails),
        phones: [],
        role: draft.role,
        roleKeys: draft.roleKeys,
        attributes: buildAttributes(defs, draft.attributes),
      };
      try {
        const out = await platform.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${wsId}/invitations`, body);
        heldInvite.drop(wsId);
        void queryClient.invalidateQueries({ queryKey: qk.invitations(wsId) });
        toast.success(out.length === 1 ? "Invitation created" : `${out.length} invitations created`);
        setResults(out);
      } catch (e) {
        const err = asPlatformError(e);
        const title = describeError(e).title;
        if (err?.code === "bad_attributes") setRefused({ general: title, attrs: attributeErrorsFrom(err.details) });
        else if (err?.code === "not_grantable" || err?.code === "owner_role") setRefused({ roles: title, attrs: {} });
        else if (err?.code === "already_member") {
          const d = err.details;
          const email = typeof d === "object" && d !== null && "email" in d && typeof d.email === "string" ? d.email : null;
          setRefused({ emails: email ? `${email} is already a member of this workspace` : title, attrs: {} });
        } else setRefused({ general: title, attrs: {} });
      }
    });

  if (results) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Invitations</DialogTitle>
          <DialogDescription>Each link is shown once. Copy it now if the email may not arrive; resend an invitation later for a new link.</DialogDescription>
        </DialogHeader>
        <InviteResults results={results} />
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CheckCircle2Icon className="size-3.5" />
          Resend or revoke invitations under Invitations.
        </p>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => {
              setResults(null);
              setShown(false);
              setDraft((d) => ({ ...EMPTY, role: d.role, roleKeys: d.roleKeys }));
            }}
          >
            Invite more
          </Button>
          <Button onClick={onDone}>Done</Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Invite people</DialogTitle>
        <DialogDescription>They get an email with a sign-in link and join when they accept.</DialogDescription>
      </DialogHeader>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        className="space-y-3"
        data-testid="invite-form"
      >
        <fieldset disabled={busy} className="space-y-3">
          <Field label="Emails" htmlFor="invite-emails" error={refused.emails ?? emailsError} help="Separate with commas or new lines. Up to 50.">
            <Textarea id="invite-emails" rows={3} autoFocus placeholder="erin@example.com, frank@example.com" aria-invalid={!!(refused.emails ?? emailsError)} className="min-h-16" value={draft.emails} onChange={(e) => edit({ emails: e.target.value })} />
          </Field>
          <div className="grid grid-cols-[9rem_1fr] gap-3">
            <Field label="Base role">
              <Select value={draft.role} onValueChange={(v) => edit({ role: v === "admin" ? "admin" : "member" })}>
                <SelectTrigger className="w-full" aria-label="Base role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {bases.map((b) => (
                    <SelectItem key={b} value={b} className="capitalize">
                      {b}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Custom roles" error={refused.roles} help="Empty = the workspace's default roles.">
              <RolePicker roles={roleOptions} value={draft.roleKeys} onChange={(v) => edit({ roleKeys: v ?? [] })} placeholder="None" id="invite-roles" />
            </Field>
          </div>
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">Attributes</p>
            <AttributeFields idPrefix="invite-attr" defs={defs} values={draft.attributes} errors={{ ...refused.attrs, ...localAttr }} onChange={(k, v) => edit({ attributes: { ...draft.attributes, [k]: v } })} />
          </div>
        </fieldset>
        {refused.general && (
          <p role="alert" className="text-xs text-destructive" data-testid="invite-error">
            {refused.general}
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              heldInvite.drop(wsId);
              onDone();
            }}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy && <Loader2Icon className="animate-spin" />}
            Send invites
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
