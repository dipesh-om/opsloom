import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import type { NotificationInput } from '../../collab/notifications.service';

/**
 * The slice of P's `NotificationsService` the engine calls (C6, D-6): `create(tx, ws, input)` in the caller's transaction,
 * answering the ids of the notifications it wrote. P's implementation (`NotificationsService`, bound in `PipelineModule`) keeps only active members (and, with a
 * `rowId`, readers of the row), batches followers' `activity` notices and pushes after the commit.
 */
export interface NotificationPort {
  create(tx: Transaction<DB>, ws: string, input: NotificationInput): Promise<string[]>;
}

export const NOTIFICATIONS = Symbol('NOTIFICATIONS');
