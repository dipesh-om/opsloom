import { accessKey, accessMatrix, diffAccess, diffUnmask, type AccessLevelName } from '@wb/config-format';
import type { CheckFinding } from '@wb/types';
import type { PlanCheck } from '../plan/checks';
import { accessSetFindings } from './access-sets';

const RANK: Record<AccessLevelName, number> = { hidden: 0, masked: 1, read: 2, edit: 3 };

/**
 * Who sees what, before and after (design: Task 21). Every role/table/column whose level changes is one warning: `access_gain` when the role sees more,
 * `access_loss` when it sees less; a role that gains the ability to reveal a masked column (`unmask_data` on a column it sees masked) blocks with
 * `unmask_widened`, unless it already held that ability on a column it saw in the clear (masking narrows); a lost ability is an `unmask_lost` warning. The matrix is the package-side mirror of the server resolver (`access-matrix.conformance.spec.ts`). Findings name roles, tables, columns
 * and levels only: never a value.
 */
export const accessCheck: PlanCheck = {
  name: 'access',
  async run(i) {
    const out: CheckFinding[] = [];
    for (const c of diffAccess(i.current, i.desired)) {
      const gain = RANK[c.to] > RANK[c.from];
      out.push({
        check: 'access',
        verdict: 'warns',
        objectId: `column:${c.table}.${c.column}`,
        code: gain ? 'access_gain' : 'access_loss',
        message: `Role ${c.role} goes from ${c.from} to ${c.to}`,
      });
    }
    // A rename keeps the object: translate the desired keys to the keys the workspace holds now before comparing, so a pure rename is neither a
    // reveal gained nor one lost, and a renamed table is judged against its old self (not "new").
    const from = (kind: string) => new Map(i.changes.filter((c) => c.op === 'rename' && c.kind === kind && c.fromKey !== undefined).map((c) => [c.key, c.fromKey!]));
    const tables = from('table');
    const roles = from('role');
    const columns = from('column');
    const added = new Set(i.changes.filter((c) => c.kind === 'table' && c.op === 'add').map((c) => c.key));
    const old = (u: { role: string; table: string; column: string }) => {
      const [table, column] = (columns.get(`${u.table}.${u.column}`) ?? `${tables.get(u.table) ?? u.table}.${u.column}`).split('.') as [string, string];
      return { role: roles.get(u.role) ?? u.role, table, column };
    };
    const id = (u: { role: string; table: string; column: string }) => `${u.role}|${u.table}|${u.column}`;
    const { gained, lost } = diffUnmask(i.current, i.desired);
    const lostIds = new Set(lost.map(id));
    const before = accessMatrix(i.current);
    const gainedOld = gained.map((u) => ({ u, o: old(u) }));
    const stillLost = new Set(lostIds);
    for (const { o } of gainedOld) stillLost.delete(id(o));
    for (const { u, o } of gainedOld) {
      if (lostIds.has(id(o))) continue; // a pure rename: the role revealed this column before
      // only a new ability to reveal widens: a role that already held unmask_data and already saw the column (read or edit) loses access by a mask (a loss above)
      if (added.has(u.table)) continue; // a table new to the workspace holds no data yet
      const was = before.get(accessKey(o.role, o.table, o.column)) ?? 'hidden';
      const held = i.current.roles[o.role]?.permissions.includes('unmask_data') ?? false;
      if (held && (was === 'read' || was === 'edit')) continue;
      out.push({ check: 'access', verdict: 'blocks', objectId: `column:${u.table}.${u.column}`, code: 'unmask_widened', message: `Role ${u.role} can now reveal this masked column` });
    }
    for (const u of lost) {
      if (!stillLost.has(id(u))) continue;
      out.push({ check: 'access', verdict: 'warns', objectId: `column:${u.table}.${u.column}`, code: 'unmask_lost', message: `Role ${u.role} can no longer reveal this masked column` });
    }
    out.push(...accessSetFindings(i.current, i.desired, i.changes));
    return out;
  },
};
