// The identity rows of the T1 Sample Ops workspace as SQL (workspace `sample-ops`, the nine people, their memberships), loaded with the
// superuser URL before the package is applied. The package itself creates the roles, tables and workflows; a member only names a role key.
// Local and snapshot use only: every user signs in with the public dev password. Idempotent (`on conflict do nothing`).

import { DEV_PASSWORD_HASH } from '../core/identity.mjs';
import { uuidv5 } from '../core/data.mjs';
import { SAMPLE_OPS } from './ids.mjs';

const ROLES = ['owner', 'approver', 'dispatcher', 'technician', 'supervisor', 'finance', 'viewer', 'region_viewer', 'region_editor'];
const FULL = { owner: 'Asha Rao', approver: 'Bala Iyer', dispatcher: 'Chitra Nair', technician: 'Dev Shah', supervisor: 'Esha Menon', finance: 'Farid Khan', viewer: 'Gita Pillai', region_viewer: 'Hana Lowe', region_editor: 'Ivan Reyes' };
/** Role keys that carry a member `region` attribute, and its value: the technician works the north, the two region roles the south and the east. */
const REGION = { technician: 'north', region_viewer: 'south', region_editor: 'east' };

/** The people. `approver` is a workspace admin who approves config plans; the technician works the north region. */
export const USERS = Object.freeze(
  ROLES.map((role) => ({
    role,
    full: FULL[role],
    email: `${role}@${SAMPLE_OPS.emailDomain}`,
    id: uuidv5(`user:${role}`, SAMPLE_OPS.ns),
    ...(REGION[role] ? { region: REGION[role] } : {}),
  })),
);

/** People with a login but no seat in the workspace: a journey needs someone who is not a member (a mention or an assignment of them is refused). */
export const OUTSIDERS = Object.freeze([{ key: 'zed', full: 'Zed Outsider', email: `zed@${SAMPLE_OPS.emailDomain}`, id: uuidv5('user:zed', SAMPLE_OPS.ns) }]);

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** Throws unless the database URL names a loopback host (the identity rows carry a known dev password). */
export function assertLoopbackDatabase(url) {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    /* unparsable: not local */
  }
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error(`sample-ops: the database is not local (${host || 'unparsable'})`);
}

/** The SQL, as one script. Pure. */
export function identitySql() {
  const owner = USERS.find((u) => u.role === 'owner');
  const out = ['-- T1 Sample Ops identity (generated from scripts/seed/sample-ops/identity.mjs; local only).'];
  out.push('do $$ declare u record; begin for u in select * from (values');
  out.push([...USERS, ...OUTSIDERS].map((u) => `  (${q(u.id)}::uuid, ${q(u.email)}, ${q(u.full)})`).join(',\n'));
  out.push(`) as t(id, email, full_name) loop
  insert into identity.users (id, email, email_verified, name) values (u.id, u.email, true, u.full_name) on conflict (id) do nothing;
  insert into identity.accounts (user_id, account_id, provider_id, password) values (u.id, u.id::text, 'credential', ${q(DEV_PASSWORD_HASH)})
    on conflict (provider_id, account_id) do nothing;
  update public.profiles set full_name = u.full_name where id = u.id;
end loop; end $$;`);
  out.push(`insert into public.workspaces (id, name, slug, key, owner_id, settings) values
  (${q(SAMPLE_OPS.id)}, 'Sample Ops', ${q(SAMPLE_OPS.slug)}, 'sample_ops', ${q(owner.id)}, '{"timezone":"Asia/Kolkata","reports":{"enabled":true}}') on conflict (id) do nothing;`);
  out.push(`insert into public.workspace_roles (workspace_id, key, name, description, is_system, position) values
  (${q(SAMPLE_OPS.id)}, 'owner', 'Owner', 'Holds every permission; exactly one per workspace', true, 0),
  (${q(SAMPLE_OPS.id)}, 'admin', 'Admin', 'Holds every permission', true, 1),
  (${q(SAMPLE_OPS.id)}, 'member', 'Member', 'Holds the permissions the workspace gives it', true, 2) on conflict (workspace_id, key) do nothing;`);
  const seat = (u) => (u.role === 'owner' ? ['owner', '{}'] : u.role === 'approver' ? ['admin', '{}'] : ['member', `{${u.role}}`]);
  out.push(
    `insert into public.workspace_members (workspace_id, user_id, role, role_keys) values\n${USERS.map((u) => {
      const [role, keys] = seat(u);
      return `  (${q(SAMPLE_OPS.id)}, ${q(u.id)}, ${q(role)}, ${q(keys)})`;
    }).join(',\n')} on conflict (workspace_id, user_id) do nothing;`,
  );
  out.push(`insert into public.workspace_quotas (workspace_id) values (${q(SAMPLE_OPS.id)}) on conflict (workspace_id) do nothing;`);
  out.push('create schema if not exists data_sample_ops authorization wb_ddl;');
  return `${out.join('\n')}\n`;
}
