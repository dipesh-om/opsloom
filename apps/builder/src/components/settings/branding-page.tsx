"use client";

// Settings > Branding (UX-T1): the ops theme of the workspace: text colour, page background, font and a decorative
// gradient. Written to `settings.branding` by PATCH workspace (`manage_workspace`); the server checks the same contrast
// rules as this form (`BrandingSchema`), and the ops app falls back to the default look for anything missing. The other
// branding fields (name, logo, primary colour, host, tiles) are kept as they are.
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import { THEME_DEFAULT_TEXT, THEME_MUTED_TEXT, contrastBetween, type Branding, type ThemeFont, type WorkspaceDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { FONT_OPTIONS, draftOf, isUnsaved, updateOf, validate, type ThemeDraft } from "./branding-form";
import { NoAccess, SettingsTabs } from "./shared";
import { useLock } from "./use-lock";

const HEX = /^#[0-9a-f]{6}$/i;
const DEFAULT_FONT = "default";
const FONT_FAMILY: Record<ThemeFont, string> = { geist: "var(--font-geist-sans)", dm_sans: "'DM Sans', sans-serif", inter: "Inter, sans-serif" };

export function BrandingPage() {
  const platform = usePlatform();
  const { wsId, can, base } = useWorkspace();
  const allowed = can("manage_workspace");
  const workspace = useQuery({ queryKey: qk.workspace(wsId), enabled: allowed, queryFn: () => platform.get<WorkspaceDTO>(`/v1/workspaces/${wsId}`) });
  const crumbs = [{ label: "Settings", href: `${base}/settings/workspace` }, { label: "Branding" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="branding" needs="Manage workspace" />
      </>
    );
  }
  return (
    <>
      <PageHeader crumbs={crumbs} />
      <SettingsTabs />
      {workspace.isPending ? (
        <div className="max-w-2xl space-y-3 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-12" />
          ))}
        </div>
      ) : workspace.isError ? (
        <p className="p-4 text-sm text-destructive">{describeError(workspace.error).title}</p>
      ) : (
        <ThemeForm key={workspace.data.id} ws={workspace.data} />
      )}
    </>
  );
}

function ColorField({ id, label, value, onChange, error, help }: { id: string; label: string; value: string; onChange: (v: string) => void; error?: string; help?: React.ReactNode }) {
  return (
    <Field label={label} htmlFor={id} error={error} help={help}>
      <div className="flex items-center gap-2">
        <span aria-hidden className="size-6 shrink-0 rounded-sm border" style={{ background: HEX.test(value.trim()) ? value.trim() : undefined }} />
        <Input id={id} className="font-mono text-xs md:text-xs" placeholder="#rrggbb" value={value} aria-invalid={!!error} onChange={(e) => onChange(e.target.value)} />
      </div>
    </Field>
  );
}

function ThemeForm({ ws }: { ws: WorkspaceDTO }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const { busy, run } = useLock();
  const stored: Branding | undefined = ws.settings.branding;
  const [base, setBase] = React.useState<ThemeDraft>(() => draftOf(stored));
  const [draft, setDraft] = React.useState<ThemeDraft>(() => draftOf(stored));
  const [shown, setShown] = React.useState(false);
  const [refused, setRefused] = React.useState<string | null>(null);
  const edit = (patch: Partial<ThemeDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setRefused(null);
  };
  const errors = shown ? validate(stored, draft) : {};
  const unsaved = isUnsaved(base, draft);

  const save = () =>
    run(async () => {
      setShown(true);
      if (Object.keys(validate(stored, draft)).length > 0) return;
      try {
        const saved = await platform.patch<WorkspaceDTO>(`/v1/workspaces/${wsId}`, updateOf(stored, draft));
        queryClient.setQueryData(qk.workspace(wsId), saved);
        const fresh = draftOf(saved.settings.branding);
        setBase(fresh);
        setDraft(fresh);
        setShown(false);
        toast.success("Branding saved");
      } catch (e) {
        setRefused(describeError(e).title);
      }
    });

  const text = HEX.test(draft.textColor.trim()) ? draft.textColor.trim() : THEME_DEFAULT_TEXT;
  const page = HEX.test(draft.pageBackground.trim()) ? draft.pageBackground.trim() : "#ffffff";
  const ratio = contrastBetween(text, page);
  const from = HEX.test(draft.gradientFrom.trim()) ? draft.gradientFrom.trim() : null;
  const to = HEX.test(draft.gradientTo.trim()) ? draft.gradientTo.trim() : null;

  return (
    <form
      className="max-w-3xl"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="branding-form"
    >
      <fieldset disabled={busy} className="divide-y">
        <Row title="Colours" description="Used across the ops app. Leave a field empty to keep the default. Contrast must be at least 4.5:1, as the server checks.">
          <div className="grid gap-3 sm:grid-cols-2">
            <ColorField id="theme-text" label="Text colour" value={draft.textColor} onChange={(v) => edit({ textColor: v })} error={errors.textColor} help={`Default ${THEME_DEFAULT_TEXT}`} />
            <ColorField id="theme-page" label="Page background" value={draft.pageBackground} onChange={(v) => edit({ pageBackground: v })} error={errors.pageBackground} help="Cards stay white." />
          </div>
        </Row>
        <Row title="Font" description="Self-hosted in the ops app; nothing is fetched from another site.">
          <Field label="Font" htmlFor="theme-font" error={errors.font} className="w-60">
            <Select value={draft.font || DEFAULT_FONT} onValueChange={(v) => edit({ font: v === DEFAULT_FONT ? "" : (v as ThemeFont) })}>
              <SelectTrigger id="theme-font" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_FONT}>Platform default</SelectItem>
                {FONT_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </Row>
        <Row title="Gradient" description="Decoration only (a band or a hero). Text never sits on it.">
          <div className="grid gap-3 sm:grid-cols-2">
            <ColorField id="theme-grad-from" label="From" value={draft.gradientFrom} onChange={(v) => edit({ gradientFrom: v })} error={errors.gradient} />
            <ColorField id="theme-grad-to" label="To" value={draft.gradientTo} onChange={(v) => edit({ gradientTo: v })} />
          </div>
        </Row>
        <Row title="Preview" description="How text reads on your page background.">
          <div className="space-y-2 rounded-lg border p-3" style={{ background: page, color: text, fontFamily: draft.font ? FONT_FAMILY[draft.font] : undefined }} data-testid="theme-preview">
            <div className="h-2 rounded-full" style={{ background: from && to ? `linear-gradient(90deg, ${from}, ${to})` : undefined }} aria-hidden />
            <p className="text-sm font-medium">Open orders</p>
            <p className="text-sm">Body text on the page background.</p>
            <p className="text-xs" style={{ color: THEME_MUTED_TEXT }}>
              Secondary text keeps the platform colour.
            </p>
          </div>
          <p className="text-xs text-muted-foreground" data-testid="theme-contrast">
            Text contrast {ratio.toFixed(1)}:1
          </p>
        </Row>
      </fieldset>
      {refused && (
        <p role="alert" className="px-4 pb-2 text-xs text-destructive" data-testid="branding-error">
          {refused}
        </p>
      )}
      <div className="flex items-center justify-end gap-2 border-t px-4 py-2">
        {unsaved && (
          <Badge variant="secondary" className="mr-auto font-normal">
            Unsaved changes
          </Badge>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!unsaved || busy}
          onClick={() => {
            setDraft(base);
            setShown(false);
            setRefused(null);
          }}
        >
          Reset
        </Button>
        <Button type="submit" size="sm" disabled={busy || !unsaved}>
          {busy && <Loader2Icon className="animate-spin" />}
          Save
        </Button>
      </div>
    </form>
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
