import { z } from "zod";
import type { PlatformMeDTO, WorkspaceDTO } from "@wb/types";
import type { PlatformClient } from "@wb/core/platform/client";
import { errorMessage } from "./errors.ts";

export type CreateWorkspaceForm = { name: string; slug: string; ownerEmail: string };
export type CreateWorkspaceErrors = Partial<Record<keyof CreateWorkspaceForm, string>>;

const NAME_MAX = 80; // the server's limit (workspaces.service)
const SLUG_RE = /^[a-z0-9-]{1,48}$/;
const UUID_SHAPED_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/; // read as an id by the resolver
const EMAIL = z.email();

/** Who gets the screen: a platform member who may manage workspaces and signed in with a second factor. The server re-checks. */
export function canCreateWorkspace(me: Pick<PlatformMeDTO, "permissions" | "mfa">): boolean {
  return me.permissions.includes("manage_platform_workspaces") && me.mfa === "aal2";
}

/** Field errors for the form (empty object = valid). The slug is optional: left empty, the server derives one from the name. */
export function validateCreateWorkspace(form: CreateWorkspaceForm): CreateWorkspaceErrors {
  const errors: CreateWorkspaceErrors = {};
  const name = form.name.trim();
  if (!name) errors.name = "Required";
  else if (name.length > NAME_MAX) errors.name = `At most ${NAME_MAX} characters`;
  const slug = form.slug.trim();
  if (slug && (!SLUG_RE.test(slug) || slug.startsWith("-") || slug.endsWith("-") || UUID_SHAPED_RE.test(slug))) {
    errors.slug = "1-48 lowercase letters, digits or dashes; no dash at either end";
  }
  if (!EMAIL.safeParse(form.ownerEmail.trim()).success) errors.ownerEmail = "Enter the owner's email address";
  return errors;
}

export type CreateWorkspaceStep = "slug" | "invite";
export type CreateWorkspaceResult = {
  workspaceId: string;
  name: string;
  /** The slug the workspace has now: the typed one once it is set, else the one the server chose. */
  slug: string;
  slugSet: boolean;
  invited: boolean;
  errors: { step: CreateWorkspaceStep; message: string }[];
};

/**
 * Create the workspace, set the typed slug, invite the owner, in that order, on the existing routes. The create call's
 * failure propagates (nothing exists yet); a later step's failure is reported in `errors` with the workspace kept, so
 * the caller retries only that step (`retryStep`) and never creates a second workspace.
 */
export async function createWorkspace(client: Pick<PlatformClient, "post" | "patch">, form: CreateWorkspaceForm): Promise<CreateWorkspaceResult> {
  if (Object.keys(validateCreateWorkspace(form)).length > 0) throw new Error("The form is not valid");
  const name = form.name.trim();
  const ws = await client.post<Pick<WorkspaceDTO, "id" | "slug" | "name">>("/v1/workspaces", { name });
  const result: CreateWorkspaceResult = { workspaceId: ws.id, name: ws.name, slug: ws.slug, slugSet: !form.slug.trim(), invited: false, errors: [] };
  for (const step of ["slug", "invite"] as const) await retryStep(client, result, form, step);
  return result;
}

/** Run one follow-up step against an existing workspace and fold its outcome into `result`. */
export async function retryStep(client: Pick<PlatformClient, "post" | "patch">, result: CreateWorkspaceResult, form: CreateWorkspaceForm, step: CreateWorkspaceStep): Promise<void> {
  result.errors = result.errors.filter((e) => e.step !== step);
  const id = result.workspaceId;
  try {
    if (step === "slug") {
      const slug = form.slug.trim();
      if (slug && !result.slugSet) {
        await client.patch(`/v1/workspaces/${id}`, { slug });
        result.slug = slug;
        result.slugSet = true;
      }
    } else if (!result.invited) {
      await client.post(`/v1/workspaces/${id}/invitations`, { emails: [form.ownerEmail.trim().toLowerCase()], role: "admin", roleKeys: [], attributes: {} });
      result.invited = true;
    }
  } catch (e) {
    result.errors.push({ step, message: errorMessage(e) });
  }
}
