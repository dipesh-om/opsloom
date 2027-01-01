// Who sees the "Overdue at migration" queue. Pure (imported by `node --test`); the server checks the permission on every request.
import { holds } from "../team/team.ts";

type Holder = { role: string; permissions: readonly string[] };

/** Owners, admins and members holding `migration_overdue_manage`. */
export function canOpenMigrationOverdue(me: Holder): boolean {
  return holds(me, "migration_overdue_manage");
}
