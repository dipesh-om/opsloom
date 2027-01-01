import type { Step } from './step.ts';

export type StepOutcome = { status: 'done'; counts?: Record<string, number> } | { status: 'failed'; code: string };

export type StepStatus = 'done' | 'failed' | 'skipped' | 'not_selected';

export interface GraphOutcome {
  /** the status of every step, by id */
  steps: Record<string, StepStatus>;
  /** the order steps were started in */
  order: string[];
  ok: boolean;
}

export interface RunGraphOptions {
  /** run only these steps and the steps they depend on (transitively) */
  only?: string[];
  /** at most this many steps in flight at once */
  concurrency: number;
  run: (s: Step) => Promise<StepOutcome>;
}

/** Throws when two steps share an id, a dependency is unknown, or the graph has a cycle (the message names step ids only). */
export function validateGraph(steps: Step[]): void {
  const byId = new Map<string, Step>();
  for (const s of steps) {
    if (byId.has(s.id)) throw new Error(`duplicate step id: ${s.id}`);
    byId.set(s.id, s);
  }
  for (const s of steps) for (const d of s.dependsOn) if (!byId.has(d)) throw new Error(`step ${s.id} depends on unknown step ${d}`);
  const state = new Map<string, 1 | 2>();
  const visit = (id: string, path: string[]): void => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new Error(`cycle in step graph: ${[...path.slice(path.indexOf(id)), id].join(' -> ')}`);
    state.set(id, 1);
    for (const d of byId.get(id)!.dependsOn) visit(d, [...path, id]);
    state.set(id, 2);
  };
  for (const s of steps) visit(s.id, []);
}

function selected(steps: Step[], only: string[] | undefined): Set<string> {
  if (!only) return new Set(steps.map((s) => s.id));
  const byId = new Map(steps.map((s) => [s.id, s]));
  const out = new Set<string>();
  const add = (id: string): void => {
    const s = byId.get(id);
    if (!s) throw new Error(`unknown step: ${id}`);
    if (out.has(id)) return;
    out.add(id);
    s.dependsOn.forEach(add);
  };
  only.forEach(add);
  return out;
}

/**
 * Runs the steps topologically, independent steps in parallel up to `concurrency`. A failed step skips its dependants (and theirs) and
 * nothing else; a thrown error from `run` counts as a failure.
 */
export async function runGraph(steps: Step[], opts: RunGraphOptions): Promise<GraphOutcome> {
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new Error('concurrency must be a positive integer');
  validateGraph(steps);
  const want = selected(steps, opts.only);
  const status: Record<string, StepStatus> = {};
  for (const s of steps) if (!want.has(s.id)) status[s.id] = 'not_selected';
  const pending = steps.filter((s) => want.has(s.id));
  const order: string[] = [];
  const running = new Map<string, Promise<void>>();

  const settle = (s: Step, o: StepOutcome | Error): void => {
    status[s.id] = o instanceof Error || o.status === 'failed' ? 'failed' : 'done';
  };

  while (pending.length > 0 || running.size > 0) {
    // skip the dependants of anything that failed or was skipped
    for (let i = pending.length - 1; i >= 0; i--) {
      const s = pending[i]!;
      if (s.dependsOn.some((d) => status[d] === 'failed' || status[d] === 'skipped')) {
        status[s.id] = 'skipped';
        pending.splice(i, 1);
      }
    }
    for (let i = 0; i < pending.length && running.size < opts.concurrency; ) {
      const s = pending[i]!;
      if (s.dependsOn.every((d) => status[d] === 'done' || status[d] === 'not_selected')) {
        pending.splice(i, 1);
        order.push(s.id);
        const p = opts.run(s).then(
          (o) => settle(s, o),
          (e: unknown) => settle(s, e instanceof Error ? e : new Error('step threw')),
        ).finally(() => running.delete(s.id));
        running.set(s.id, p);
      } else i++;
    }
    if (running.size > 0) await Promise.race(running.values());
  }
  return { steps: status, order, ok: Object.values(status).every((v) => v === 'done' || v === 'not_selected') };
}
