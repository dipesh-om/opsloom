import type { TenantContext } from '../request-context';

/** JSON with object keys sorted at every depth, so key order never changes the result. */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/**
 * Cache-key fragment for everything about a `TenantContext` that can change a resolved access: workspace, actor
 * identity, roles and the actor's attributes (they feed row filters through `bindActor`), attributes serialized
 * order-independently.
 */
export function actorCacheKey(ctx: TenantContext): string {
  const a = ctx.actor;
  return [ctx.workspaceId, a.kind, a.userId ?? '', a.workflowId ?? '', a.syncId ?? '', a.apiKeyId ? `key:${a.apiKeyId}` : '', a.roles.join(','), stableStringify(a.attributes ?? {})].join('|');
}
