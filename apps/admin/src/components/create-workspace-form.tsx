"use client";

import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Field } from "@wb/ui/blocks/field";
import { usePlatform } from "@wb/core/platform/react";
import { createWorkspace, retryStep, validateCreateWorkspace, type CreateWorkspaceForm as Form, type CreateWorkspaceResult, type CreateWorkspaceStep } from "@/lib/create-workspace";
import { errorMessage } from "@/lib/errors";

const STEP_LABEL: Record<CreateWorkspaceStep, string> = { slug: "Set the slug", invite: "Invite the owner" };

/**
 * Name, slug (optional) and the owner's email. Creating makes the signed-in platform admin the workspace's first owner
 * (the platform's only create path); the owner email is invited as an admin, and ownership is handed over from the
 * workspace's own settings once they accept. A step that fails after the workspace exists is retried on its own.
 */
export function CreateWorkspaceForm() {
  const client = usePlatform();
  const [form, setForm] = React.useState<Form>({ name: "", slug: "", ownerEmail: "" });
  const [touched, setTouched] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<CreateWorkspaceResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const errors = validateCreateWorkspace(form);
  const valid = Object.keys(errors).length === 0;
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await createWorkspace(client, form));
      toast.success("Workspace created");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const retry = async (step: CreateWorkspaceStep) => {
    if (!result || busy) return;
    setBusy(true);
    const next = { ...result, errors: [...result.errors] };
    await retryStep(client, next, form, step);
    setResult(next);
    setBusy(false);
  };

  if (result) {
    return (
      <div className="grid max-w-xl gap-4 p-4" data-testid="create-workspace-result">
        <p className="text-sm">
          <span className="font-medium">{result.name}</span> was created as <code className="font-mono text-xs">{result.slug}</code>.
        </p>
        <ul className="grid gap-2 text-sm">
          <li>{result.slugSet ? "Slug set." : "Slug not changed."}</li>
          <li>{result.invited ? `Invitation sent to ${form.ownerEmail.trim().toLowerCase()} as admin.` : "The owner has not been invited yet."}</li>
        </ul>
        {result.errors.map((er) => (
          <div key={er.step} role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
            <span>
              {STEP_LABEL[er.step]} failed: {er.message}
            </span>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void retry(er.step)}>
              Try again
            </Button>
          </div>
        ))}
        <p className="text-xs text-muted-foreground">You are the workspace&apos;s owner until you transfer ownership in its settings, once the invitee has accepted.</p>
        <div className="flex gap-2">
          <Button asChild size="sm">
            <Link href={`/workspaces/${result.workspaceId}`}>Open workspace</Link>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <Link href="/workspaces">Back to workspaces</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form className="grid max-w-xl gap-4 p-4" onSubmit={(e) => void submit(e)} noValidate>
      <Field label="Name" htmlFor="ws-name" error={touched ? errors.name : undefined}>
        <Input id="ws-name" autoComplete="off" value={form.name} onChange={set("name")} />
      </Field>
      <Field label="Slug" htmlFor="ws-slug" error={touched ? errors.slug : undefined} help="Used in URLs. Leave empty to derive it from the name.">
        <Input id="ws-slug" className="font-mono text-xs md:text-xs" autoComplete="off" value={form.slug} onChange={set("slug")} />
      </Field>
      <Field label="Owner's email" htmlFor="ws-owner" error={touched ? errors.ownerEmail : undefined} help="Invited as an admin. You stay the owner until you transfer ownership.">
        <Input id="ws-owner" type="email" autoComplete="off" value={form.ownerEmail} onChange={set("ownerEmail")} />
      </Field>
      {error && (
        <p role="alert" className="text-sm text-destructive" data-testid="create-workspace-error">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? "Creating…" : "Create workspace"}
        </Button>
        <Button asChild type="button" variant="ghost">
          <Link href="/workspaces">Cancel</Link>
        </Button>
      </div>
    </form>
  );
}
