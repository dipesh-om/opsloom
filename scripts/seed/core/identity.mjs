// The identity rows of the T1 core workspace as SQL (workspace `core`, its roles, the twelve users, members, the platform member),
// built from the data in data.mjs and loaded by the snapshot builder before `seedCore` runs over /v1. Same shape as db/seed.dev.sql.
// Local and snapshot use only: every user signs in with the public dev password `password123` (the constant scrypt hash below),
// like the demo seed. Idempotent (`on conflict do nothing`).

import { CORE, ROLES, USERS } from './data.mjs';

/** `password123` as Better Auth's scrypt hash (salt:key); the same constant as db/seed.dev.sql. */
export const DEV_PASSWORD_HASH =
  'd040f13f1985af651c8e5ec2bf670e9d:f00f0be08898570bd74e04ea04ce17fe4602272ed3d83eaf0316f8319b0da6d43ee9832f18c3b0f609aaf67925a7f28d1885bee234f5b60aed7d51b91a2ead24';

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const arr = (a) => `'{${a.join(',')}}'`;
const KEY = /^[a-z][a-z0-9_]*$/;
const check = (s) => {
  if (!KEY.test(s)) throw new Error(`core identity: unsafe key ${s}`);
  return s;
};

/** The SQL, as one script. Pure. */
export function identitySql() {
  const owner = USERS.find((u) => u.role === 'owner');
  const out = [];
  out.push('-- T1 core identity (generated from scripts/seed/core/data.mjs; local only).');
  out.push('do $$ declare u record; begin for u in select * from (values');
  out.push(USERS.map((u) => `  (${q(u.id)}::uuid, ${q(u.email)}, ${q(u.full)})`).join(',\n'));
  out.push(`) as t(id, email, full_name) loop
  insert into identity.users (id, email, email_verified, name) values (u.id, u.email, true, u.full_name) on conflict (id) do nothing;
  insert into identity.accounts (user_id, account_id, provider_id, password) values (u.id, u.id::text, 'credential', ${q(DEV_PASSWORD_HASH)})
    on conflict (provider_id, account_id) do nothing;
  update public.profiles set full_name = u.full_name where id = u.id;
end loop; end $$;`);
  out.push(`insert into public.workspaces (id, name, slug, key, owner_id, settings) values
  (${q(CORE.id)}, ${q(CORE.name)}, ${q(CORE.slug)}, ${q(CORE.key)}, ${q(owner.id)}, '{"timezone":"Asia/Kolkata","reports":{"enabled":true}}') on conflict (id) do nothing;`);
  out.push(`insert into public.workspace_roles (workspace_id, key, name, description, is_system, position) values
  (${q(CORE.id)}, 'owner', 'Owner', 'Holds every permission; exactly one per workspace', true, 0),
  (${q(CORE.id)}, 'admin', 'Admin', 'Holds every permission', true, 1),
  (${q(CORE.id)}, 'member', 'Member', 'Holds the permissions the workspace gives it', true, 2) on conflict (workspace_id, key) do nothing;`);
  out.push(
    `insert into public.workspace_roles (workspace_id, key, name, permissions, position) values\n${ROLES.map(
      (r, i) => `  (${q(CORE.id)}, ${q(check(r.key))}, ${q(r.name)}, ${arr(r.permissions.map(check))}, ${10 + i})`,
    ).join(',\n')} on conflict (workspace_id, key) do nothing;`,
  );
  out.push(
    `insert into public.workspace_members (workspace_id, user_id, role, role_keys) values\n${USERS.filter((u) => u.role)
      .map((u) => `  (${q(CORE.id)}, ${q(u.id)}, ${q(u.role)}, ${arr(u.roleKeys.map(check))})`)
      .join(',\n')} on conflict (workspace_id, user_id) do nothing;`,
  );
  out.push(`insert into public.workspace_quotas (workspace_id) values (${q(CORE.id)}) on conflict (workspace_id) do nothing;`);
  out.push(`create schema if not exists data_${check(CORE.key)} authorization wb_ddl;`);
  const plat = USERS.filter((u) => u.platform);
  if (plat.length) {
    out.push(
      `insert into public.platform_members (user_id, role) values\n${plat.map((u) => `  (${q(u.id)}, ${q(`platform_${check(u.platform)}`)})`).join(',\n')} on conflict (user_id) do nothing;`,
    );
  }
  return `${out.join('\n')}\n`;
}
