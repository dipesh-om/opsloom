// Evaluation traces (spec §4.6): the value of each operator application, in the order they finish. Volume is capped at
// TRACE_CAP nodes and at a byte budget of values (each node's value is a copy), then one `…truncated` node follows.
import type { TraceNode } from '@wb/types';
import { POISON, toPlain } from './values.ts';

/** Trace volume per evaluation; one `…truncated` node follows the last. */
export const TRACE_CAP = 5000;

/** Trace volume shared by an evaluation and the rules it calls. */
export interface TraceTally {
  nodes: number;
  spent: number;
}

export class TraceRecorder {
  readonly nodes: TraceNode[] = [];
  private truncated = false;
  private readonly print: ((expr: unknown) => string) | undefined;
  private readonly budget: { weigh: (v: unknown) => number; bytes: number } | undefined;
  private readonly tally: TraceTally;
  constructor(print?: (expr: unknown) => string, budget?: { weigh: (v: unknown) => number; bytes: number }, tally: TraceTally = { nodes: 0, spent: 0 }) {
    this.print = print;
    this.budget = budget;
    this.tally = tally;
  }
  /** Room for the trace of a called rule (`weight`: bytes of its input and value)? Else one `…truncated` node. */
  admit(weight: number): boolean {
    if (this.truncated) return false;
    this.tally.nodes++;
    this.tally.spent += weight;
    if (this.tally.nodes > TRACE_CAP || (this.budget !== undefined && this.tally.spent > this.budget.bytes)) {
      this.truncated = true;
      this.nodes.push({ path: '', op: '…truncated', text: '', value: null });
      return false;
    }
    return true;
  }
  record(path: string, op: string, expr: unknown, value: unknown): void {
    if (this.truncated) return;
    if (this.budget && value !== POISON) this.tally.spent += this.budget.weigh(value);
    if (this.tally.nodes >= TRACE_CAP || (this.budget !== undefined && this.tally.spent > this.budget.bytes)) {
      this.truncated = true;
      this.nodes.push({ path: '', op: '…truncated', text: '', value: null });
      return;
    }
    const node: TraceNode = { path, op, text: '', value: value === POISON ? null : toPlain(value) };
    const print = this.print;
    if (print) {
      // Printed on first read: a trace nobody displays costs no printing.
      let cached: string | undefined;
      Object.defineProperty(node, 'text', {
        enumerable: true,
        configurable: true,
        get: () => (cached ??= print(expr)),
        set: (v: string) => void (cached = v),
      });
    }
    this.tally.nodes++;
    this.nodes.push(node);
  }
}
