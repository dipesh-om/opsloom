import type { MyAccessDTO, ResolvedAccess, TableAction } from '@wb/types';

/** `MyAccessDTO`: `EffectiveAccess` plus `scoped` (whether each granted action is row-scoped), never predicates. */
export function toMyAccessDTO(access: ResolvedAccess): MyAccessDTO {
  const { rowPredicate, ...effective } = access;
  const scoped: Partial<Record<TableAction, boolean>> = {};
  for (const action of effective.actions) scoped[action] = rowPredicate[action] !== null;
  const transitions: MyAccessDTO['transitions'] = {};
  for (const [wf, list] of Object.entries(effective.transitions)) transitions[wf] = list.map((t) => ({ key: t.key, hasCondition: t.condition != null }));
  return { ...effective, transitions, scoped };
}
