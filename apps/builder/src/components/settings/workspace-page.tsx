"use client";

// Settings > Workspace: name, address (slug), joining by email domain, default roles, loop depth, and the read-only
// quotas. Ported from the v2 general page onto /v1; PATCH sends only the fields that changed.
import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import type { RoleDTO, UpdateWorkspaceRequest, WorkspaceDTO, WorkspaceQuotasDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { DEPTH_RANGE, draftOf, isUnsaved, rebaseDraft, updateOf, validateDraft, type DraftErrors, type WorkspaceDraft } from "./forms";
import { heldWorkspace } from "./held";
import { grantableRoles } from "./member-rules";
import { MfaPolicySection } from "./mfa-policy-section";
import { NoAccess, SettingsTabs } from "./shared";
import { useLock } from "./use-lock";
import { useRoles } from "@wb/core/table-grid/use-table-query";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { formatNumber } from "@wb/core/format";

export function WorkspacePage() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const allowed = can("manage_workspace");
  const workspace = useQuery({ queryKey: qk.workspace(wsId), enabled: allowed, queryFn: () => platform.get<WorkspaceDTO>(`/v1/workspaces/${wsId}`) });
  const roles = useRoles(wsId, { enabled: allowed });
  const quotas = useQuery({ queryKey: qk.quotas(wsId), enabled: allowed, queryFn: () => platform.get<WorkspaceQuotasDTO>(`/v1/workspaces/${wsId}/quotas`) });
  const crumbs = [{ label: "Settings", href: `${base}/settings/workspace` }, { label: "Workspace" }];

  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="workspace settings" needs="Manage workspace" />
      </>
    );
  }
  return (
    <>
      <PageHeader crumbs={crumbs} />
      <SettingsTabs />
      {workspace.isPending ? (
        <div className="max-w-2xl space-y-3 p-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-12" />
          ))}
        </div>
      ) : workspace.isError ? (
        <p className="p-4 text-sm text-destructive">{describeError(workspace.error).title}</p>
      ) : (
        <div className="max-w-2xl">
          <WorkspaceForm key={workspace.data.id} ws={workspace.data} roles={roles.data ?? []} rolesReady={roles.isSuccess} />
          <MfaPolicySection ws={workspace.data} roles={roles.data ?? []} />
          <QuotasSection quotas={quotas} />
        </div>
      )}
    </>
  );
}

function WorkspaceForm({ ws, roles, rolesReady }: { ws: WorkspaceDTO; roles: RoleDTO[]; rolesReady: boolean }) {
  const platform = usePlatform();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { wsId, me, locked } = useWorkspace();
  const { busy, run } = useLock();
  // a locked workspace (config as code) is read here until an owner opens an unlock window
  const readOnly = busy || locked;
  // `base` is what the draft was seeded from: only fields that differ from it are validated and sent, and a refetched
  // workspace re-seeds the fields the user has not touched.
  const [state, setState] = React.useState<{ base: WorkspaceDraft; draft: WorkspaceDraft }>(() => {
    const fresh = draftOf(ws);
    const held = heldWorkspace.get(wsId);
    return held ? { base: fresh, draft: rebaseDraft(held.base, held.draft, fresh) } : { base: fresh, draft: fresh };
  });
  const { base, draft } = state;
  const setDraft = (f: (d: WorkspaceDraft) => WorkspaceDraft) => setState((s) => ({ ...s, draft: f(s.draft) }));
  const fresh = draftOf(ws);
  if (JSON.stringify(state.base) !== JSON.stringify(fresh)) setState({ base: fresh, draft: rebaseDraft(state.base, state.draft, fresh) }); // re-seed during render

  const [shown, setShown] = React.useState(false); // validation messages appear after the first save attempt
  const [refused, setRefused] = React.useState<DraftErrors & { roles?: string; general?: string }>({});
  const errors = { ...(shown ? validateDraft(draft, base) : {}), ...refused };
  const unsaved = isUnsaved(base, draft);
  React.useEffect(() => heldWorkspace.hold(wsId, unsaved, { base, draft }), [wsId, unsaved, base, draft]);

  const edit = (patch: Partial<WorkspaceDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setRefused({});
  };

  const save = () =>
    run(async () => {
      setShown(true);
      if (Object.keys(validateDraft(draft, base)).length > 0) return;
      const body: UpdateWorkspaceRequest = updateOf(base, draft);
      if (Object.keys(body).length === 0) return;
      try {
        const saved = await platform.patch<WorkspaceDTO>(`/v1/workspaces/${wsId}`, body);
        queryClient.setQueryData(qk.workspace(wsId), saved);
        heldWorkspace.drop(wsId);
        setState({ base: draftOf(saved), draft: draftOf(saved) });
        setShown(false);
        setRefused({});
        toast.success("Workspace saved");
        // The layout carries the name and the address: a slug change moves to the new address, else refresh it.
        if (saved.slug !== ws.slug) router.replace(`/w/${saved.slug}/settings/workspace`);
        else router.refresh();
      } catch (e) {
        const code = asPlatformError(e)?.code;
        const title = describeError(e).title;
        if (code === "slug_taken") setRefused({ slug: title });
        else if (code === "not_grantable") setRefused({ roles: title });
        else setRefused({ general: title });
      }
    });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="workspace-form"
    >
      <fieldset disabled={readOnly} className="divide-y">
        <Row title="Workspace" description="Shown in the switcher and on invitations.">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" htmlFor="ws-name" error={errors.name}>
              <Input id="ws-name" value={draft.name} aria-invalid={!!errors.name} onChange={(e) => edit({ name: e.target.value })} />
            </Field>
            <Field label="Address (slug)" htmlFor="ws-slug" error={errors.slug} help={<span className="font-mono">/w/{draft.slug.trim().toLowerCase() || "..."}</span>}>
              <Input id="ws-slug" className="font-mono text-xs md:text-xs" value={draft.slug} aria-invalid={!!errors.slug} onChange={(e) => edit({ slug: e.target.value })} />
            </Field>
          </div>
        </Row>
        <Row title="Joining by email domain" description="People signed in with a confirmed email on these domains can join from the ops panel without an invite.">
          <Field label="Allowed email domains" htmlFor="ws-domains" error={errors.domains} help="Comma-separated, for example acme.com, acme.in.">
            <Input id="ws-domains" placeholder="acme.com" value={draft.domains} aria-invalid={!!errors.domains} onChange={(e) => edit({ domains: e.target.value })} />
          </Field>
          <Field label="Default roles" error={errors.roles} help="Custom roles given to domain joiners and to invitees without explicit roles. You can only add roles you could grant yourself; roles already set stay listed so they can be removed.">
            {rolesReady ? (
              <RolePicker
                roles={grantableRoles(roles, me, ws.defaultRoleKeys).map((r) => ({ key: r.key, name: r.name, is_system: false, description: r.description }))}
                value={draft.defaultRoleKeys}
                onChange={(v) => edit({ defaultRoleKeys: v ?? [] })}
                placeholder="None"
                id="ws-default-roles"
              />
            ) : (
              <Skeleton className="h-9" data-testid="ws-roles-loading" />
            )}
          </Field>
        </Row>
        <Row title="Engine" description="Emitters that start other workflows can chain; runs deeper than this fail instead of looping.">
          <Field label="Max invoke depth" htmlFor="ws-depth" error={errors.maxInvokeDepth} className="w-40">
            <Input
              id="ws-depth"
              type="number"
              min={DEPTH_RANGE.min}
              max={DEPTH_RANGE.max}
              value={draft.maxInvokeDepth}
              aria-invalid={!!errors.maxInvokeDepth}
              onChange={(e) => edit({ maxInvokeDepth: e.target.value })}
            />
          </Field>
        </Row>
      </fieldset>
      {errors.general && (
        <p role="alert" className="px-4 pb-2 text-xs text-destructive" data-testid="workspace-error">
          {errors.general}
        </p>
      )}
      <div className="flex items-center justify-end gap-2 border-t px-4 py-2">
        {unsaved && (
          <Badge variant="secondary" className="mr-auto font-normal" data-testid="workspace-unsaved">
            Unsaved changes
          </Badge>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!unsaved || busy}
          onClick={() => {
            heldWorkspace.drop(wsId);
            setState({ base: draftOf(ws), draft: draftOf(ws) });
            setShown(false);
            setRefused({});
          }}
        >
          Reset
        </Button>
        <Button type="submit" size="sm" disabled={readOnly || !unsaved}>
          {busy && <Loader2Icon className="animate-spin" />}
          Save
        </Button>
      </div>
    </form>
  );
}

function QuotasSection({ quotas }: { quotas: { isPending: boolean; isError: boolean; data?: WorkspaceQuotasDTO } }) {
  const items: [string, string, keyof WorkspaceQuotasDTO][] = [
    ["Rows per day", "New rows accepted per day, across all tables.", "rowsPerDay"],
    ["Syncs", "Inflow syncs the workspace can have.", "maxSyncs"],
    ["Runs per hour", "Workflow runs that can start per hour.", "runsPerHour"],
  ];
  return (
    <Row title="Quotas" description="Set by the platform team; shown here for reference.">
      {quotas.isPending ? (
        <Skeleton className="h-12" />
      ) : quotas.isError || !quotas.data ? (
        <p className="text-xs text-muted-foreground">Quotas are not available right now.</p>
      ) : (
        <dl className="grid gap-3 sm:grid-cols-3" data-testid="quotas">
          {items.map(([label, hint, key]) => (
            <div key={key} className="rounded-md border px-3 py-2" title={hint}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="text-sm font-medium tabular-nums" data-testid={`quota-${key}`}>
                {formatNumber(quotas.data![key])}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Row>
  );
}

function Row({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-3 border-b px-4 py-4 md:grid-cols-[13rem_1fr]">
      <div>
        <h3 className={sectionTitleClass}>{title}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="min-w-0 space-y-3">{children}</div>
    </section>
  );
}
