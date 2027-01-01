import type { EmitterDTO, NamedCheck, Problem, TransitionDTO } from '@wb/types';

/**
 * A `hidden` state lock hides the column from the member on reads, so a function the member triggers sees no value for it (spec
 * 2026-11-20-state-lock-hidden-reads, D12). A function check or transform that reads the row on a transition is warned unless the transition reads as
 * the workflow (`read_as: workflow`, which still sees the value). A transform is the worse case: it would WRITE a wrong value, with no error.
 *
 * What counts as "reads the row": a `row` binding, or `row.` in any binding (a lookup or query whose expression or filter is `{{row.col}}`), the same test the
 * form warning applies. What it cannot tell stays silent (known false negatives, listed in the docs): a binding that reads OTHER rows of the table, a
 * form used outside a transition, a function body that reads a column no binding names.
 *
 * The columns a transition can lose: those hidden in its from-state; EVERY state's when it has no from-state (`fromStateKey` null, "from any state");
 * plus `elsewhere`, the columns another workflow bound to the same table hides in some state (the row can be in any state of that workflow).
 * START CHECKS (`startChecks`, `binding.startChecks`) read the row as the starter (`readAsTables` is not passed; only their own lookup/query/schema
 * bindings read as the workflow), so the same drop applies to them in any state.
 *
 * `hiddenByState`: per state key, the columns that state hides (the locked columns and the calculated ones reading them). Names the
 * check or transform, the columns and the state. Pure; findings carry keys only, never a value.
 */
export type LockReadTransition = Pick<TransitionDTO, 'key' | 'readAs' | 'checks' | 'transforms'> & { fromStateKey: string | null };

export interface LockReadExtras {
  /** Per state key, the columns other workflows on the same table hide there (the row can be in any state of those workflows). */
  elsewhere?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Start checks to inspect, with the path prefix they are reported under. */
  startChecks?: readonly { path: string; checks: readonly NamedCheck[] }[];
}

/** True when a function's bindings read the row: a `row` binding, or `row.` anywhere in a binding (an expression or filter over `{{row.col}}`). */
export function bindingsReadRow(bindings: readonly unknown[]): boolean {
  return bindings.some((b) => typeof b === 'object' && b !== null && (b as { kind?: unknown }).kind === 'row') || /\brow\./.test(JSON.stringify(bindings));
}

const union = (...sets: (ReadonlySet<string> | undefined)[]): Set<string> => new Set(sets.flatMap((s) => (s ? [...s] : [])));
/** `state 'a' (x, y); state 'b' (z)`: the states that hide something and what they hide, sorted. */
const statesText = (m: ReadonlyMap<string, ReadonlySet<string>> | undefined, whose = ''): string =>
  [...(m ?? [])].filter(([, cols]) => cols.size > 0).sort(([a], [b]) => a.localeCompare(b)).map(([state, cols]) => `state '${state}'${whose} (${[...cols].sort().join(', ')})`).join('; ');

export function stateLockReadProblems(
  transitions: readonly LockReadTransition[],
  hiddenByState: ReadonlyMap<string, ReadonlySet<string>>,
  extras: LockReadExtras = {},
): Problem[] {
  const out: Problem[] = [];
  const anyState = union(...hiddenByState.values());
  const elsewhereCols = union(...(extras.elsewhere ? extras.elsewhere.values() : []));
  const fix = 'Set read_as: workflow on the transition.';
  for (const t of transitions) {
    if (t.readAs === 'workflow') {
      // the function sees the whole row and its output is written to the row or the run context, which members read: nothing here can say what it copies
      // the copy lands in a column that stays readable in every state, so a column hidden in ANY state counts, not only the from-state's
      const seen = union(anyState, elsewhereCols);
      if (seen.size > 0)
        for (const x of t.transforms)
          if ('function' in x && bindingsReadRow(x.function.bindings))
            out.push({
              level: 'warning',
              code: 'state_lock_transform_copy',
              message: `The transform '${x.key}' on transition '${t.key}' reads the whole row (read_as: workflow) and writes its output where members read it; ${[...seen].sort().join(', ')} ${seen.size === 1 ? 'is' : 'are'} hidden from members in some state, so make sure the function does not copy ${seen.size === 1 ? 'it' : 'them'} into a visible column or the run context.`,
              path: `transitions.${t.key}.transforms.${x.key}`,
            });
      continue;
    }
    const own = t.fromStateKey === null ? anyState : hiddenByState.get(t.fromStateKey);
    const hidden = union(own, elsewhereCols);
    if (hidden.size === 0) continue;
    const columns = [...hidden].sort().join(', ');
    const where = [
      ...(own && own.size > 0 ? [t.fromStateKey === null ? `${statesText(hiddenByState)} (the transition leaves from any state)` : `state '${t.fromStateKey}'`] : []),
      ...(elsewhereCols.size > 0 ? [`${statesText(extras.elsewhere, ' of another workflow on this table')}`] : []),
    ].join(' and ');
    const warnFor = (kind: 'check' | 'transform', key: string, path: string) =>
      out.push({
        level: 'warning',
        code: 'state_lock_hides_read',
        message:
          `The ${kind} '${key}' on transition '${t.key}' reads the row, and ${where} hides ${columns} from members: ` +
          `for a member the function sees no value for ${hidden.size === 1 ? 'it' : 'them'}${kind === 'transform' ? ' and writes its output from that' : ''}. ${fix}`,
        path,
      });
    for (const c of t.checks) if (c.function && bindingsReadRow(c.function.bindings)) warnFor('check', c.key, `transitions.${t.key}.checks.${c.key}`);
    for (const x of t.transforms) if ('function' in x && bindingsReadRow(x.function.bindings)) warnFor('transform', x.key, `transitions.${t.key}.transforms.${x.key}`);
  }
  const startHidden = union(anyState, elsewhereCols);
  if (startHidden.size > 0) {
    const columns = [...startHidden].sort().join(', ');
    for (const { path, checks } of extras.startChecks ?? []) {
      for (const c of checks) {
        if (!c.function || !bindingsReadRow(c.function.bindings)) continue;
        out.push({
          level: 'warning',
          code: 'state_lock_hides_read',
          message:
            `The start check '${c.key}' reads the row as the member who starts the run, and ${[statesText(hiddenByState), statesText(extras.elsewhere, ' of another workflow on this table')].filter(Boolean).join('; ')} hide${startHidden.size === 1 ? 's' : ''} ${columns} from members: ` +
            'for a member the function sees no value for it when the row is in that state. A start check has no read_as; read the value through a lookup binding of its own or move the check to a transition with read_as: workflow.',
          path: `${path}.${c.key}`,
        });
      }
    }
  }
  return out;
}

/**
 * A connector emitter's write-back puts fields of the provider's answer (or of its `transform`'s output) into a row column or the run context, which run
 * viewers read. A column a state hides can get there two ways, and nothing here can prove either: the `transform` function reads the row (it runs as the
 * workflow and sees the hidden value), or the `config.inputs` (rendered over the payload, exactly as the provider receives them; `sentColumns` is injected by validate.ts, which owns the canary root) send the hidden value to the provider, which may echo it back. Warns for each; silent
 * without a write-back, for a disabled emitter, or when nothing is hidden. Counts a column hidden in ANY state of this workflow or of another one on
 * the table (`elsewhere`): the copy lands where members read in every state. Findings carry keys only, never a value. These are warnings; validateGraph turns the `config.inputs` one into an error for a saver without manage on the table
 * (H-2026-12-16-EMITTER-REFUSE).
 */
export function stateLockWriteBackProblems(
  emitters: readonly EmitterDTO[],
  hiddenByState: ReadonlyMap<string, ReadonlySet<string>>,
  elsewhere?: ReadonlyMap<string, ReadonlySet<string>>,
  sentColumns?: (e: EmitterDTO, hidden: ReadonlySet<string>) => string[],
  triggerHidden?: ReadonlySet<string>,
): Problem[] {
  const out: Problem[] = [];
  // `hidden`: the bound table's columns (handed to `sentColumns` as the row's); `triggerHidden`: the columns hidden on a table a row invoker of this workflow watches, which only the run context holds
  const hidden = union(...hiddenByState.values(), ...(elsewhere ? elsewhere.values() : []));
  const all = union(hidden, triggerHidden ?? new Set<string>());
  if (all.size === 0) return out;
  const list = [...all].sort().join(', ');
  const plural = all.size !== 1;
  for (const e of emitters) {
    if (!e.enabled || e.target !== 'connector' || !e.writeBack || Object.keys(e.writeBack).length === 0) continue;
    if (e.transform && bindingsReadRow(e.transform.bindings))
      out.push({
        level: 'warning',
        code: 'state_lock_transform_copy',
        message: `The transform of emitter '${e.id}' reads the row and its output is written back where members read it (a row column or the run context); ${list} ${plural ? 'are' : 'is'} hidden from members in some state, so make sure the function does not copy ${plural ? 'them' : 'it'} into the write-back.`,
        path: `emitters.${e.id}.transform`,
      });
    const sent = sentColumns ? [...new Set(sentColumns(e, hidden))].sort() : [];
    if (sent.length > 0)
      out.push({
        level: 'warning',
        code: 'state_lock_writeback_copy',
        message: `The inputs of emitter '${e.id}' send ${sent.join(', ')} to the provider, members cannot read ${sent.length === 1 ? 'it' : 'them'} in some state, and the emitter has a write-back: an answer that echoes the value would put it where members read it.`,
        path: `emitters.${e.id}.config.inputs`,
      });
  }
  return out;
}
