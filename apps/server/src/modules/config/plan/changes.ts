import { createHash } from 'node:crypto';
import type { Change } from '@wb/config-format';
import type { ConfigChange } from '@wb/types';

/**
 * The hash of the changes of a plan, field values included (it is a digest, so it carries none): the apply recomputes the changes under its lock and
 * refuses (`plan_changed`) unless they are exactly the planned ones.
 */
export function changesHash(changes: readonly Change[]): string {
  return createHash('sha256').update(JSON.stringify(changes)).digest('hex');
}

/**
 * A change as a plan reports it: the object, the operation, the PATHS of the fields that change and the KEYS of the rows that change. The before and
 * after of a field are dropped (a value of a field or of a row is never in a plan, a report, a log or an audit entry).
 */
export function sanitizeChange(c: Change): ConfigChange {
  return {
    op: c.op,
    id: c.id,
    kind: c.kind,
    key: c.key,
    ...(c.fromKey !== undefined ? { fromKey: c.fromKey } : {}),
    ...(c.fields !== undefined ? { fields: c.fields.map((f) => f.path) } : {}),
    ...(c.rows !== undefined ? { rows: { added: [...c.rows.added], changed: [...c.rows.changed], removed: [...c.rows.removed] } } : {}),
    ...(c.blocked !== undefined ? { blocked: c.blocked.reason } : {}),
  };
}
