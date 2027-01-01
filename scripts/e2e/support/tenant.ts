/** Which seeded world an e2e run signs in to: the neutral core workspace (the default, on both tiers), or Sample Ops (`E2E_WORLD=sample-ops`). Pure; reads only the env it is given. */
import { ROLES, USERS } from '../../seed/core/data.mjs';
import type { Tier } from './tier.ts';

export interface Tenant {
  slug: string;
  id: string;
  /** The name the sidebar shows. */
  name: string;
}

export const CORE_TENANT: Tenant = { slug: 'core', id: 'cccccccc-0000-0000-0000-000000000001', name: 'Core' };
/** The Sample Ops workspace the T1 build applies from examples/sample-ops (scripts/seed/sample-ops/ids.mjs SAMPLE_OPS). */
export const SAMPLE_OPS_TENANT: Tenant = { slug: 'sample-ops', id: '5a3b0000-0000-4000-8000-000000000001', name: 'Sample Ops' };

/** The tier of this run: `E2E_TIER=t2` selects the T2 stack (a Sample Ops stack); anything else is T1. The workspace is `worldOf`'s, not the tier's. */
export function currentTier(env: Record<string, string | undefined> = process.env): Tier {
  return env.E2E_TIER === 't2' ? 't2' : 't1';
}

export type WorkspaceWorld = 'core' | 'sample-ops';

/** The world a run signs in to: `E2E_WORLD=sample-ops` when set so, else the core workspace, whatever the tier. */
export function worldOf(env: Record<string, string | undefined> = process.env): WorkspaceWorld {
  return env.E2E_WORLD === 'sample-ops' ? 'sample-ops' : 'core';
}

/** The workspace of a run. `tier` is kept so that the callers (`tenantFor(currentTier())`) stay as they are: the tier no longer decides it. */
export const tenantFor = (_tier: Tier, env: Record<string, string | undefined> = process.env): Tenant => {
  return worldOf(env) === 'sample-ops' ? SAMPLE_OPS_TENANT : CORE_TENANT;
};

/** The core person that plays a demo seed user (scripts/seed/core/data.mjs USERS); a user with no stand-in has no T1 equivalent. */
export const T1_STAND_IN: Readonly<Record<string, string>> = {
  alice: 'owner',
  bob: 'admin',
  carol: 'city_manager',
  dave: 'onboarding_agent',
  erin: 'verification_manager',
  frank: 'driver_manager',
  gita: 'delivery_executive',
  hari: 'receiver_executive',
  kiran: 'finance',
  mohan: 'member',
};

/** People of db/seed.dev.sql that every tier and world has: the platform staff, and the outsider of the Globex workspace. They sign in as `<name>@example.com` on core too. */
const EVERY_WORLD = new Set(['pat', 'quinn', 'vera', 'zed']);

/** The sign-in email of a seed user: `<role>@core.example.com` (the stand-in role in `T1_STAND_IN`); the platform staff and the Globex outsider keep `<name>@example.com`. */
export function emailFor(user: string, tier: Tier = currentTier(), env: Record<string, string | undefined> = process.env): string {
  void tier;
  if (EVERY_WORLD.has(user)) return `${user}@example.com`;
  const role = T1_STAND_IN[user];
  if (!role) throw new Error(`seed user ${user} has no stand-in on the core workspace: build the user in the test`);
  return `${role}@core.example.com`;
}

interface CorePerson { name: string; full: string; id: string; roleKeys?: string[] }

function corePerson(user: string): CorePerson {
  const role = T1_STAND_IN[user];
  const p = (USERS as readonly CorePerson[]).find((u) => u.name === role);
  if (!p) throw new Error(`seed user ${user} has no stand-in on the core workspace`);
  return p;
}

/** The user id of a seed user in the world of this run (a member cell stores it). */
export function userIdFor(user: string, _env: Record<string, string | undefined> = process.env): string {
  return corePerson(user).id;
}

/** The name the app shows for a seed user: 'Core City Manager' for carol. */
export function nameFor(user: string, _env: Record<string, string | undefined> = process.env): string {
  return corePerson(user).full;
}

/** The label of a seed user in the member picker: the plain full name, 'Core City Manager' for carol. */
export function memberLabel(user: string, _env: Record<string, string | undefined> = process.env): string {
  return corePerson(user).full;
}

/** A case-insensitive pattern for the name of a seed user, with optional pattern text before and after it. */
export function nameRe(user: string, before = '', after = '', env: Record<string, string | undefined> = process.env): RegExp {
  return new RegExp(`${before}${nameFor(user, env).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${after}`, 'i');
}

/** One word of a seed user's name to type into a search or a mention box. It holds no space, because a mention ends at a space; it matches by substring and is unique to the user. The first word after 'Core' of the full name, lowercase ('city' for Core City Manager, 'onboarding' for Core Onboarding Agent). */
export function queryFor(user: string, _env: Record<string, string | undefined> = process.env): string {
  return corePerson(user).full.split(' ')[1].toLowerCase();
}
