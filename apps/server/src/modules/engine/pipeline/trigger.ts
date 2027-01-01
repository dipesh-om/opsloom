import { PlatformError } from '../../../common/errors';
import type { Trigger } from './pipeline-context';

/** The part of the actor `resolveTrigger` looks at. */
export interface TriggerActor {
  kind: string;
  apiKeyId?: string | undefined;
}

/**
 * Which trigger a `fire` runs as. A user identity fires as a user and nothing else, and only a non-user identity may name another
 * trigger: neither a route nor a job payload can turn a user request into an automatic, signal or timer fire (or the reverse).
 * 'effect' is never a trigger of `fire` (an effect's fired transition runs inside the parent's commit).
 */
export function resolveTrigger(actor: TriggerActor, requested: Trigger | undefined): Trigger {
  const user = actor.kind === 'user';
  if (requested === 'effect') throw new PlatformError('internal', "Trigger 'effect' cannot be fired through the pipeline");
  if (user && (requested === undefined || requested === 'user')) return 'user';
  if (!user && requested !== undefined && requested !== 'user') return requested;
  throw new PlatformError('internal', `A ${actor.kind} actor cannot fire a transition as trigger '${requested ?? 'user'}'`);
}
