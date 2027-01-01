import type { UpdateWorkspaceRequest } from '@wb/types';
import type { KindApplier } from '../kind-applier';
import { asApp, same } from './util';

const SETTING_KEYS = ['timezone', 'businessHours', 'branding', 'rules', 'reports', 'mfaRequiredRoles'] as const;

/**
 * The workspace settings of the package: timezone, business hours, branding, rules, reports, the roles that need a second factor and the
 * default roles (modules are the module applier's). Only what differs is sent, and a key the package no longer has is sent as `undefined`
 * (the settings update merges shallowly, so that removes it). It goes through `updateSettingsInTx`, so every rule of the settings route
 * runs, and it never carries `configPolicy` (the policy key): the update refuses that key and the engine refuses a package that has it.
 *
 * Known limit: a sub-key of `reports` that the package drops is kept (the reports setting merges key by key).
 */
export const settingsApplier: KindApplier = {
  kind: 'settings',
  async apply(_change, env) {
    const cur = env.st.current.settings as Record<string, unknown>;
    const des = env.st.desired.settings as Record<string, unknown>;
    const settings: Record<string, unknown> = {};
    for (const k of SETTING_KEYS) if (!same(cur[k], des[k])) settings[k] = des[k];
    const body: UpdateWorkspaceRequest = {};
    if (Object.keys(settings).length > 0) body.settings = settings as NonNullable<UpdateWorkspaceRequest['settings']>;
    if (!same(cur.defaultRoleKeys, des.defaultRoleKeys)) body.defaultRoleKeys = des.defaultRoleKeys as string[];
    if (Object.keys(body).length === 0) return;
    const { post } = await asApp(env, () => env.svc.workspaces.updateSettingsInTx(env.tx, env.ctx, body));
    env.st.addPost(post);
  },
};
