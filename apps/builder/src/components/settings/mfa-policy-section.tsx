"use client";

// Settings > Workspace > Second factor (SP1-01): which roles must sign in with a second factor, and how many of them have
// enrolled. Saved on its own (PATCH settings.mfaRequiredRoles); the server asks for a second-factor session to widen it.
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import type { MfaPolicyDTO, RoleDTO, WorkspaceDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Field } from "@wb/ui/blocks/field";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { MFA_POLICY_MAX_ROLES, enrolmentLabel, policyErrorMessage, policyOptions, policyUnchanged } from "./mfa-policy-view";

export function MfaPolicySection({ ws, roles }: { ws: WorkspaceDTO; roles: RoleDTO[] }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const saved = ws.settings.mfaRequiredRoles ?? [];
  const [picked, setPicked] = React.useState<string[]>(saved);
  // a refetched workspace (another tab, another admin) re-seeds the picker unless this user has edits in progress
  const savedKey = JSON.stringify([...saved].sort());
  const [seenKey, setSeenKey] = React.useState(savedKey);
  if (seenKey !== savedKey) {
    setSeenKey(savedKey);
    if (policyUnchanged(JSON.parse(seenKey) as string[], picked)) setPicked(saved);
  }
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const policy = useQuery({ queryKey: qk.mfaPolicy(wsId), queryFn: () => platform.get<MfaPolicyDTO>(`/v1/workspaces/${wsId}/mfa-policy`) });
  const unchanged = policyUnchanged(saved, picked);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await platform.patch<WorkspaceDTO>(`/v1/workspaces/${wsId}`, { settings: { mfaRequiredRoles: picked } });
      queryClient.setQueryData(qk.workspace(wsId), next);
      setPicked(next.settings.mfaRequiredRoles ?? []);
      await queryClient.invalidateQueries({ queryKey: qk.mfaPolicy(wsId) });
      toast.success("Second-factor policy saved");
    } catch (e) {
      setError(policyErrorMessage(e) ?? describeError(e).title);
    } finally {
      setBusy(false);
    }
  };

  const summary = policy.data ? enrolmentLabel(policy.data) : null;
  return (
    <section className="grid gap-3 border-b px-4 py-4 md:grid-cols-[13rem_1fr]" data-testid="mfa-policy">
      <div>
        <h3 className={sectionTitleClass}>Second factor</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">Members with these roles must sign in with an authenticator code or a recovery code to act in this workspace.</p>
      </div>
      <div className="min-w-0 space-y-3">
        <Field label="Roles that need a second factor" htmlFor="ws-mfa-roles" error={error ?? undefined} help="Changing this needs a session opened with a code. Members who have not enrolled are asked to enrol when they next open the workspace.">
          <RolePicker roles={policyOptions(roles)} value={picked} onChange={(v) => { setPicked((v ?? []).slice(0, MFA_POLICY_MAX_ROLES)); setError(null); }} placeholder="None" id="ws-mfa-roles" disabled={busy} />
        </Field>
        {summary && (
          <p className="text-xs text-muted-foreground" data-testid="mfa-policy-summary">
            {summary}
            {policy.data && policy.data.pending.length > 0 ? `; ${policy.data.pending.length} still to enrol` : ""}
          </p>
        )}
        {policy.isError && <p className="text-xs text-muted-foreground">Enrolment counts are not available right now.</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={busy || unchanged} onClick={() => { setPicked(saved); setError(null); }}>
            Reset
          </Button>
          <Button type="button" size="sm" disabled={busy || unchanged} onClick={() => void save()}>
            {busy && <Loader2Icon className="animate-spin" />}
            Save policy
          </Button>
        </div>
      </div>
    </section>
  );
}
