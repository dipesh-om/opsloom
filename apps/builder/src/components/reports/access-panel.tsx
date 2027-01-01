"use client";

import * as React from "react";
import { CheckIcon, XIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@wb/ui/components/button";
import { describeError } from "@/lib/errors";
import { useReportAccess, useSaveAccess } from "@/lib/reports-api";
import type { ReportDefinition } from "@/lib/reports-dto";
import { useWorkspace } from "@/lib/workspace";
import { addScopeDimension, coverageView, toggleGrant } from "./build-model";
import type { TableMeta } from "./definition-model";
import { Panel } from "./panel";
import { useRoles } from "@wb/core/table-grid/use-table-query";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { commitK, kOf, overridableMeasures, overrideErrorText, parseK, percentCompanions, setOverrideWithCompanions, setOverride, type Override } from "./kmin-model";
import { useReport, useWorkspaceFloor } from "@/lib/reports-api";

type Action = "view" | "export";

/** 8. Access: role grants (view, export) and, per granted role, whether it can open the report (✓) or why not (✗). */
export function AccessPanel({ reportId, def, metas, dirty, onDefinition }: { reportId: string; def: ReportDefinition; metas: TableMeta[]; dirty: boolean; onDefinition: (d: ReportDefinition) => void }) {
  const { wsId } = useWorkspace();
  const roles = useRoles(wsId);
  const access = useReportAccess(reportId);
  const save = useSaveAccess(reportId);
  const grants = new Map((access.data?.grants ?? []).map((g) => [g.roleKey, g.actions]));
  const toggle = (roleKey: string, action: Action) => {
    const all = new Map(grants).set(roleKey, toggleGrant(grants.get(roleKey) ?? [], action));
    save.mutate({ grants: [...all].filter(([, a]) => a.length).map(([key, a]) => ({ roleKey: key, actions: a })) }, { onError: (e) => toast.error(describeError(e).title) });
  };
  const report = useReport(reportId);
  const overrides: Override[] = access.data?.overrides ?? [];
  const grantBody = () => [...grants].filter(([, a]) => a.length).map(([key, a]) => ({ roleKey: key, actions: a }));
  const floor = useWorkspaceFloor();
  // one save at a time (Enter then blur is one edit); the new set is built from the stored one when the edit is made
  const saving = React.useRef(false);
  const saveOverrides = async (next: (current: Override[]) => Override[]): Promise<boolean> => {
    if (saving.current) return false;
    saving.current = true;
    try {
      await save.mutateAsync({ grants: grantBody(), overrides: next(access.data?.overrides ?? []) });
      return true;
    } catch (e) {
      toast.error(overrideErrorText(e) ?? describeError(e).title);
      return false;
    } finally {
      saving.current = false;
    }
  };
  const measures = overridableMeasures(def);
  const coverage = access.data ? coverageView(access.data) : [];
  return (
    <Panel title="8. Access" hint="Who can open this report. A role whose own row access the report cannot honour is refused." testId="report-access">
      {dirty && <p className="text-xs text-muted-foreground">Coverage is checked on the saved definition. Save to re-check.</p>}
      {report.data?.rebuildRequired && (
        <p role="status" className="text-xs text-muted-foreground" data-testid="kmin-rebuild-required">
          A small-group change is waiting for a rebuild. Readers it applies to cannot open the report until the build finishes.
        </p>
      )}
      {roles.isPending || access.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : access.isError ? (
        <p className="text-sm text-destructive">{describeError(access.error).title}</p>
      ) : (
        <ul className="space-y-2">
          {(roles.data ?? []).map((r) => {
            const actions = grants.get(r.key) ?? [];
            const cov = coverage.find((c) => c.roleKey === r.key);
            return (
              <li key={r.key} className="space-y-1" data-testid="access-role">
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <span className="w-40 truncate font-medium">{r.name}</span>
                  {(["view", "export"] as const).map((a) => (
                    <label key={a} className="flex items-center gap-1.5 text-xs">
                      <Checkbox checked={actions.includes(a)} disabled={save.isPending} onCheckedChange={() => toggle(r.key, a)} data-testid={`access-${a}`} aria-label={`${r.name} can ${a}`} />
                      {a === "view" ? "View" : "Export"}
                    </label>
                  ))}
                  {actions.length > 0 && cov && (
                    <span className={cov.ok ? "text-success-foreground" : "text-destructive"} data-testid="coverage-mark">
                      {cov.ok ? <CheckIcon className="size-4" aria-hidden /> : <XIcon className="size-4" aria-hidden />}
                      <span className="sr-only">{cov.ok ? "Can open" : "Cannot open"}</span>
                    </span>
                  )}
                </div>
                {actions.includes("view") && measures.length > 0 && (
                  <KMinEditor
                    roleName={r.name}
                    roleKey={r.key}
                    measures={measures}
                    overrides={overrides}
                    busy={save.isPending}
                    floor={floor}
                    def={def}
                    onSet={(measureKey, kMin) => saveOverrides((cur) => (kMin === undefined ? setOverride(cur, measureKey, r.key, undefined) : setOverrideWithCompanions(def, cur, measureKey, r.key, kMin)))}
                  />
                )}
                {actions.length > 0 && cov && !cov.ok && (
                  <ul className="ml-40 space-y-0.5" aria-live="polite" data-testid="coverage-reasons">
                    {cov.reasons.map((reason, i) => (
                      <li key={i} className="flex items-center gap-2 text-xs text-destructive">
                        {reason.message}
                        {reason.fixColumn && (
                          <Button type="button" size="xs" variant="outline" data-testid="coverage-fix" onClick={() => {
                            try {
                              onDefinition(addScopeDimension(def, metas, reason.fixColumn as string));
                            } catch (e) {
                              toast.error(e instanceof Error ? e.message : "Cannot add this scope dimension");
                            }
                          }}>
                            Add {reason.fixColumn} as a scope dimension
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

/**
 * Small-group blanking of one role (k_min): the role reads a measure over a column it cannot see, with groups of fewer than k
 * rows blanked. Ticking a measure applies the workspace floor; a larger k blanks more. Saving queues a rebuild; the owner/admin
 * rules are the server's.
 */
function KMinEditor({ roleName, roleKey, measures, overrides, busy, floor, def, onSet }: { roleName: string; roleKey: string; measures: { key: string; label: string }[]; overrides: Override[]; busy: boolean; floor: number; def: ReportDefinition; onSet: (measureKey: string, kMin: number | undefined) => Promise<boolean> }) {
  const mine = overrides.filter((o) => o.roleKey === roleKey).length;
  return (
    <details className="ml-0 text-xs sm:ml-40" data-testid="kmin-editor">
      <summary className="cursor-pointer text-muted-foreground">
        Small groups for {roleName}: {mine === 0 ? "none blanked" : `${mine} measure${mine === 1 ? "" : "s"} blanked`}
      </summary>
      <p className="mt-1 text-muted-foreground">
        Lets this role read a measure over a column it cannot see. Groups with fewer rows than k show “(too few)”. The workspace floor is {floor}: that is the k when you tick a measure, and the smallest k you can save unless you are an owner or admin.
      </p>
      <ul className="mt-1 space-y-1">
        {measures.map((m) => (
          <KMinRow key={m.key} label={m.label} roleName={roleName} k={kOf(overrides, m.key, roleKey)} floor={floor} companions={percentCompanions(def, m.key).map((c) => measures.find((x) => x.key === c)?.label ?? c)} busy={busy} onSet={(v) => onSet(m.key, v)} />
        ))}
      </ul>
    </details>
  );
}

function KMinRow({ label, roleName, k, floor, companions, busy, onSet }: { label: string; roleName: string; k: number | null | undefined; floor: number; companions: string[]; busy: boolean; onSet: (kMin: number | undefined) => Promise<boolean> }) {
  const on = k !== undefined;
  const shown = k == null ? "" : String(k);
  const [text, setText] = React.useState(shown);
  // the field follows the saved value when that changes (adjusting state while rendering, React's documented pattern)
  const [seen, setSeen] = React.useState(shown);
  if (seen !== shown) {
    setSeen(shown);
    setText(shown);
  }
  const parsed = parseK(text, floor);
  const errId = React.useId();
  const commit = async () => {
    const next = commitK(on, k, text, floor);
    if (next !== null && !(await onSet(next))) setText(shown);
  };
  return (
    <li className="flex flex-wrap items-center gap-2" data-testid="kmin-row">
      <label className="flex items-center gap-1.5">
        <Checkbox checked={on} disabled={busy} onCheckedChange={(c) => void onSet(c ? floor : undefined)} aria-label={`${roleName} reads ${label} with small groups blanked`} data-testid="kmin-on" />
        {label}
      </label>
      {on && (
        <>
          <label className="flex items-center gap-1 text-muted-foreground">
            k
            <Input
              inputMode="numeric"
              className="h-7 w-16"
              value={text}
              placeholder={String(floor)}
              readOnly={busy}
              aria-label={`Smallest group shown for ${label}, ${roleName}`}
              aria-invalid={!parsed.ok}
              aria-describedby={parsed.ok ? undefined : errId}
              onChange={(e) => setText(e.target.value)}
              onBlur={() => void commit()}
              onKeyDown={(e) => e.key === "Enter" && void commit()}
              data-testid="kmin-k"
            />
          </label>
          {k === null && <span role="status" className="text-destructive">Blanking is off for this measure (set by an owner or admin).</span>}
          {!parsed.ok && <span id={errId} role="alert" className="text-destructive">{parsed.message}</span>}
          {parsed.ok && parsed.belowFloor && <span role="status" className="text-muted-foreground">Below the workspace floor ({floor}): only an owner or admin can save this.</span>}
          {companions.length > 0 && <span className="text-muted-foreground">Also covers {companions.join(" and ")}, which this ratio needs.</span>}
        </>
      )}
    </li>
  );
}
