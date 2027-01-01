import type { PackageModel, RoleFile, SettingsFile } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import type { IdKeys } from './id-keys';

/** Built-in roles that every workspace has and that the package never carries: they hold every permission by definition. */
export const UNEXPORTED_ROLE_KEYS: ReadonlySet<string> = new Set(['owner', 'admin']);

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Settings, attributes and roles (spec section 3: `workspace/settings.yaml`, `attributes.yaml`, `roles/`). Members and role assignments never appear. */
export async function exportWorkspace(tx: Transaction<DB>, ctx: TenantContext, ik: IdKeys): Promise<Pick<PackageModel, 'settings' | 'attributes' | 'roles'>> {
  const ws = ctx.workspaceId;
  const w = (
    await sql<{ settings: Record<string, unknown> | null; default_role_keys: string[] }>`
      select settings, default_role_keys from public.workspaces where id = ${ws}::uuid`.execute(tx)
  ).rows[0];
  if (!w) throw new PlatformError('not_found', 'Not found');
  const stored = w.settings ?? {};

  const moduleRows = (
    await sql<{ id: string; key: string; name: string; description: string | null; icon: string | null; color: string | null; position: number }>`
      select id, key, name, description, icon, color, position from public.modules where workspace_id = ${ws}::uuid order by position, key`.execute(tx)
  ).rows;

  // only what the file format knows; seed and bulk-seed markers are runtime state
  const settings: SettingsFile = {
    ...(stored.timezone !== undefined ? { timezone: stored.timezone as string } : {}),
    ...(stored.businessHours !== undefined ? { businessHours: stored.businessHours as NonNullable<SettingsFile['businessHours']> } : {}),
    ...(stored.branding !== undefined ? { branding: stored.branding as NonNullable<SettingsFile['branding']> } : {}),
    modules: moduleRows.map((m) => ({
      key: m.key,
      name: m.name,
      ...(m.description !== null ? { description: m.description } : {}),
      ...(m.icon !== null ? { icon: m.icon } : {}),
      ...(m.color !== null ? { color: m.color } : {}),
      position: m.position,
    })),
    defaultRoleKeys: [...w.default_role_keys].sort(byText),
    ...(stored.rules !== undefined ? { rules: stored.rules as NonNullable<SettingsFile['rules']> } : {}),
    ...(stored.reports !== undefined ? { reports: stored.reports as NonNullable<SettingsFile['reports']> } : {}),
    ...(Array.isArray(stored.mfaRequiredRoles) ? { mfaRequiredRoles: [...(stored.mfaRequiredRoles as string[])].sort(byText) } : {}),
  };

  const attrRows = (
    await sql<{ key: string; label: string; type: string; options: unknown; options_source: { table: string; labelColumn: string } | null; position: number }>`
      select key, label, type, options, options_source, position from public.workspace_attributes where workspace_id = ${ws}::uuid order by position, key`.execute(tx)
  ).rows;
  const liveTables = new Set(
    (await sql<{ id: string }>`select id from public.data_tables where workspace_id = ${ws}::uuid and archived_at is null`.execute(tx)).rows.map((t) => t.id),
  );
  const attributes: PackageModel['attributes'] = attrRows.map((a) => {
    // a table-sourced attribute has no fixed options; the stored value is a row of the source table. An archived source table is not in the
    // package: the attribute keeps its key (roles and policies name it) and becomes one with fixed, empty options.
    const sourced = a.options_source !== null && liveTables.has(a.options_source.table);
    return {
      key: a.key,
      label: a.label,
      type: a.type as PackageModel['attributes'][number]['type'],
      options: sourced ? null : a.options_source !== null ? [] : ((a.options as PackageModel['attributes'][number]['options']) ?? []),
      source: sourced ? { table: ik.table(a.options_source!.table), labelColumn: a.options_source!.labelColumn } : null,
      position: a.position,
    };
  });

  const roleRows = (
    await sql<{ key: string; name: string; description: string | null; permissions: string[]; member_scope: string | null }>`
      select key, name, description, permissions, member_scope from public.workspace_roles where workspace_id = ${ws}::uuid order by position, key`.execute(tx)
  ).rows.filter((r) => !UNEXPORTED_ROLE_KEYS.has(r.key));
  const moduleAccess = (
    await sql<{ role_key: string; module_id: string; actions: string[]; scopes: Record<string, unknown> | null }>`
      select role_key, module_id, actions, scopes from public.module_access where workspace_id = ${ws}::uuid`.execute(tx)
  ).rows;
  const moduleKey = new Map(moduleRows.map((m) => [m.id, m.key]));
  const roles: PackageModel['roles'] = {};
  for (const r of roleRows) {
    const access = moduleAccess
      .filter((a) => a.role_key === r.key && moduleKey.has(a.module_id))
      .map((a) => ({
        module: moduleKey.get(a.module_id)!,
        actions: [...a.actions].sort(byText) as NonNullable<RoleFile['moduleAccess']>[number]['actions'],
        ...(a.scopes && Object.keys(a.scopes).length > 0 ? { scopes: a.scopes as NonNullable<RoleFile['moduleAccess']>[number]['scopes'] } : {}),
      }))
      .sort((a, b) => byText(a.module, b.module));
    roles[r.key] = {
      key: ik.role(r.key),
      name: r.name,
      ...(r.description !== null ? { description: r.description } : {}),
      permissions: [...r.permissions].sort(byText) as RoleFile['permissions'],
      ...(r.member_scope !== null ? { memberScope: r.member_scope } : {}),
      ...(access.length > 0 ? { moduleAccess: access } : {}),
    };
  }
  return { settings, attributes, roles };
}
