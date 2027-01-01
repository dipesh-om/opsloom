import type { Change, PackageModel } from '@wb/config-format';
import type { CheckFinding } from '@wb/types';

/**
 * Task 21b: who may do what, beyond the column levels of `accessMatrix`. Every set below is reduced to items; an item is either a
 * **grant** (its presence widens access: a table action, a role permission, a workflow flag, an allowed role, a default role) or a **restriction**
 * (its presence narrows: a row or hub scope, a member scope, a state lock). A grant added or a restriction removed is `access_gain`; the reverse is
 * `access_loss`; a restriction that changes is a gain (conservative: the new expression is not compared), except a state lock, which has an order.
 * Findings name object keys only: never a scope expression. Renames of roles, tables, workflows and transitions are followed, so a pure rename is no change.
 */
interface Item {
  id: string;
  object: string;
  message: string;
  /** Restrictions only: what is restricted by (compared for equality). */
  value?: string;
  /** Restrictions with an order (state locks): a higher rank restricts more. */
  rank?: number;
}
type Items = { grants: Map<string, Item>; restrictions: Map<string, Item> };

const SHOWN_BY_MATRIX = new Set(['view', 'edit']);
const LOCK_RANK = { read: 1, hidden: 2 } as const;

function renames(changes: readonly Change[], kind: string): Map<string, string> {
  return new Map(changes.filter((c) => c.op === 'rename' && c.kind === kind && c.fromKey !== undefined).map((c) => [c.key, c.fromKey!]));
}

function itemsOf(m: PackageModel, changes: readonly Change[], translate: boolean): Items {
  const role = translate ? renames(changes, 'role') : new Map<string, string>();
  const table = translate ? renames(changes, 'table') : new Map<string, string>();
  const workflow = translate ? renames(changes, 'workflow') : new Map<string, string>();
  const transition = translate ? renames(changes, 'transition') : new Map<string, string>();
  const r = (k: string) => role.get(k) ?? k;
  const grants = new Map<string, Item>();
  const restrictions = new Map<string, Item>();
  const grant = (id: string, object: string, message: string) => void grants.set(id, { id, object, message });
  const restrict = (id: string, object: string, message: string, value: string, rank?: number) => void restrictions.set(id, { id, object, message, value, ...(rank !== undefined ? { rank } : {}) });

  for (const [key, ro] of Object.entries(m.roles ?? {})) {
    for (const p of ro.permissions) if (p !== 'unmask_data') grant(`perm|${r(key)}|${p}`, `role:${key}`, `Role ${key} holds permission ${p}`);
    const scope = (ro as { memberScope?: string | null }).memberScope;
    if (scope) restrict(`memberScope|${r(key)}`, `role:${key}`, `Role ${key} manages members only within ${scope}`, scope);
  }
  for (const [key, b] of Object.entries(m.tables ?? {})) {
    const t = table.get(key) ?? key;
    for (const g of b.access.grants) {
      for (const a of g.actions) if (!SHOWN_BY_MATRIX.has(a)) grant(`action|${t}|${r(g.role)}|${a}`, `table:${key}`, `Role ${g.role} may ${a} on table ${key}`);
      for (const [a, expr] of Object.entries(g.scopes ?? {})) if (expr != null) restrict(`rowScope|${t}|${r(g.role)}|${a}`, `table:${key}`, `Role ${g.role} is row-scoped for ${a} on table ${key}`, JSON.stringify(expr));
    }
  }
  for (const [key, b] of Object.entries(m.workflows ?? {})) {
    const w = workflow.get(key) ?? key;
    for (const g of b.workflow.access.grants) {
      for (const f of ['canStart', 'canViewRuns', 'canDesign', 'canPublish'] as const) if (g[f]) grant(`wf|${w}|${r(g.role)}|${f}`, `workflow:${key}`, `Role ${g.role} has ${f} on workflow ${key}`);
    }
    for (const l of b.workflow.stateLocks) restrict(`lock|${w}|${l.state}|${l.column}`, `workflow:${key}`, `Column ${l.column} is ${l.level} from state ${l.state} in workflow ${key}`, l.level, LOCK_RANK[l.level]);
    for (const [tk, tr] of Object.entries(b.transitions)) {
      const t = transition.get(`${key}.${tk}`) ?? `${w}.${tk}`;
      for (const a of tr.allowedRoles) grant(`allowed|${t}|${r(a)}`, `transition:${key}.${tk}`, `Role ${a} may fire transition ${tk} of workflow ${key}`);
      const hub = (tr as { hubScope?: unknown }).hubScope;
      if (hub != null) restrict(`hub|${t}`, `transition:${key}.${tk}`, `Transition ${tk} of workflow ${key} is hub-scoped`, JSON.stringify(hub));
    }
  }
  for (const k of m.settings?.defaultRoleKeys ?? []) grant(`default|${r(k)}`, 'settings:settings', `Role ${k} is a default role for new members`);
  return { grants, restrictions };
}

export function accessSetFindings(current: PackageModel, desired: PackageModel, changes: readonly Change[]): CheckFinding[] {
  const cur = itemsOf(current, changes, false);
  const des = itemsOf(desired, changes, true);
  const out: CheckFinding[] = [];
  const emit = (code: 'access_gain' | 'access_loss', item: Item) => out.push({ check: 'access', verdict: 'warns', objectId: item.object, code, message: item.message });
  for (const [id, it] of des.grants) if (!cur.grants.has(id)) emit('access_gain', it);
  for (const [id, it] of cur.grants) if (!des.grants.has(id)) emit('access_loss', it);
  for (const [id, it] of cur.restrictions) {
    const next = des.restrictions.get(id);
    if (!next) emit('access_gain', it);
    else if (next.value !== it.value) emit(next.rank !== undefined && it.rank !== undefined && next.rank > it.rank ? 'access_loss' : 'access_gain', next);
  }
  for (const [id, it] of des.restrictions) if (!cur.restrictions.has(id)) emit('access_loss', it);
  return out;
}
