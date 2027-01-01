import type { PlatformPermissionKey, PlatformRole } from '@wb/types';
import { PlatformError } from '../../common/errors';
import { type Actor, getRequestContext } from '../../common/request-context';

/** The caller of a platform route, as `PlatformGuard` resolved it for this request. */
export interface PlatformContext {
  actor: Actor & { userId: string };
  userId: string;
  role: PlatformRole | null;
  permissions: PlatformPermissionKey[];
  aal: 'aal1' | 'aal2';
  requestId: string;
}

/**
 * The resolved platform caller (routes behind `PlatformGuard`; `internal` anywhere else). Never carries a workspace:
 * workspace-targeted work names it explicitly and runs in `DbService.withPlatformWorker`.
 */
export function platformContext(): PlatformContext {
  const rc = getRequestContext();
  const actor = rc.actor;
  if (!actor || actor.kind !== 'user' || !actor.userId || !rc.platform) throw new PlatformError('internal', 'platformContext() outside a platform route');
  return { actor: actor as PlatformContext['actor'], userId: actor.userId, ...rc.platform, requestId: rc.requestId };
}
