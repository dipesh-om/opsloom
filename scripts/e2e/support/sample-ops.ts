// Sample Ops (T1) e2e helpers: sign in as one of its seeded people and find a generated row by its stable key.
import { createPlatformClient, type PlatformClient } from '@wb/core/platform/client';
import { rowId } from '../../seed/sample-ops/ids.mjs';
import type { Page } from '@playwright/test';
import { SEED_PASSWORD, signInWithEmail } from './auth.ts';
import { SAMPLE_OPS_TENANT } from './tenant.ts';
import { envUrl } from './urls.ts';

export { SAMPLE_OPS_TENANT };

export type SampleRole = 'owner' | 'approver' | 'dispatcher' | 'technician' | 'supervisor' | 'finance' | 'viewer' | 'region_viewer' | 'region_editor';

/** The address of the Sample Ops person with `role`. */
export const sampleEmail = (role: SampleRole | 'zed'): string => `${role}@sample-ops.example.test`;

/** Signs the Sample Ops person with `role` in to an app through its login page. */
export const signInSample = (page: Page, role: SampleRole, app: 'builder' | 'ops' | 'admin'): Promise<void> => signInWithEmail(page, sampleEmail(role), app);

/** The id of generated row `key` of `table` (same uuidv5 the seed used). */
export const rowIdOf = (table: string, key: string): string => rowId(table, key);

/** A platform client signed in as the Sample Ops person with `role` (`<role>@sample-ops.example.test`). */
export function sampleUser(role: SampleRole): Promise<PlatformClient> {
  let c = clients.get(role);
  if (!c) clients.set(role, (c = signIn(role)));
  return c;
}

const clients = new Map<SampleRole, Promise<PlatformClient>>(); // one sign-in per person per worker: the sign-in limiter is 10/min per address

async function signIn(role: SampleRole): Promise<PlatformClient> {
  const baseUrl = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL').replace(/\/+$/, '');
  const origin = envUrl('BUILDER_URL');
  const signInReq = () =>
    fetch(`${baseUrl}/v1/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email: sampleEmail(role), password: SEED_PASSWORD }),
    });
  let res = await signInReq();
  if (res.status === 429) {
    await new Promise((r) => setTimeout(r, 61_000)); // wait out the limiter window once
    res = await signInReq();
  }
  if (!res.ok) throw new Error(`sample-ops sign-in failed for ${role}: ${res.status}`);
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const token = async (): Promise<string> => {
    const tr = await fetch(`${baseUrl}/v1/auth/token`, { headers: { cookie } });
    const body = (await tr.json().catch(() => ({}))) as { token?: unknown };
    if (!tr.ok || typeof body.token !== 'string') throw new Error(`sample-ops token failed for ${role}: ${tr.status}`);
    return body.token;
  };
  return createPlatformClient({ baseUrl, client: 'ops', getAccessToken: token });
}
