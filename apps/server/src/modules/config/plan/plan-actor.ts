import type { Actor } from '../../../common/request-context';

/**
 * The actor as a stored plan keeps it (SP-REQ-5): who asked, the key when it was a key call, and the person the key says it acts for. The plan worker
 * runs under this snapshot, so the audit entries it writes carry the same attribution as the request that made the plan.
 */
export function planActorOf(actor: Actor): Actor {
  return { kind: actor.kind, userId: actor.userId, roles: actor.roles, attributes: {}, ...(actor.apiKeyId ? { apiKeyId: actor.apiKeyId } : {}), ...(actor.apiKeyId && actor.onBehalfOf ? { onBehalfOf: actor.onBehalfOf } : {}) };
}
