// Term lists (spec §5.4): a signed sum of lines, each line rounded, with conditions and brackets. Evaluation shares the
// rule's session, so each line's expressions count against the same limits, operation budget and trace.
import type { RuleTrace, TermListBody } from '@wb/types';
import { Dec, DecError } from '../decimal.ts';
import type { Session } from '../eval/evaluate.ts';
import type { Limits } from '../eval/limits.ts';
import { POISON, truthy } from '../eval/values.ts';
import type { ShapeIssue } from './evaluate-rule.ts';

/** Line count, bracket indices (0-based, in range, a line in at most one bracket), signs and rounding. */
export function termListShapeIssues(body: TermListBody, limits: Limits): ShapeIssue[] {
  const bad = (message: string, path: string): ShapeIssue => ({ code: 'invalid_definition', message, path });
  if (body === null || typeof body !== 'object' || !Array.isArray(body.lines)) return [bad('A term list needs lines.', '')];
  if (body.lines.length > limits.termLines) {
    return [{ code: 'limit', limit: 'termLines', message: `The term list has ${body.lines.length.toLocaleString('en-US')} lines; the limit is ${limits.termLines.toLocaleString('en-US')} (termLines).`, path: '/lines' }];
  }
  const out: ShapeIssue[] = [];
  const n = body.lines.length;
  body.lines.forEach((l, i) => {
    const sign = (l as { sign?: unknown } | null)?.sign;
    if (sign !== 1 && sign !== -1) out.push(bad(`Line ${i + 1}: the sign must be 1 or -1.`, `/lines/${i}/sign`));
  });
  const round = body.round;
  if (round !== null && round !== undefined && !(Number.isInteger(round) && round >= 0 && round <= 10)) {
    out.push(bad('Rounding must be null (none) or a whole number of places from 0 to 10.', '/round'));
  }
  if (body.brackets !== undefined) {
    if (!Array.isArray(body.brackets)) return [...out, bad('The brackets must be a list.', '/brackets')];
    if (body.brackets.length > limits.termLines) {
      return [...out, { code: 'limit', limit: 'termLines', message: `The term list has more than ${limits.termLines.toLocaleString('en-US')} brackets (termLines).`, path: '/brackets' }];
    }
    const owner = new Map<number, number>();
    body.brackets.forEach((b, bi) => {
      const lines = (b as { lines?: unknown } | null)?.lines;
      if (!Array.isArray(lines)) {
        out.push(bad(`Bracket ${bi + 1} needs a list of line numbers.`, `/brackets/${bi}/lines`));
        return;
      }
      // A line can be in one bracket, so a valid list is never longer than the number of lines: stop at the first excess.
      for (let j = 0; j < lines.length && j <= n; j++) {
        const li = lines[j];
        if (!Number.isInteger(li) || (li as number) < 0 || (li as number) >= n) {
          out.push(bad(`Bracket ${bi + 1} names line ${String(li)}, which does not exist (lines are numbered from 0).`, `/brackets/${bi}/lines/${j}`));
        } else if (owner.has(li as number)) {
          out.push(bad(`Line ${li} is in more than one bracket.`, `/brackets/${bi}/lines/${j}`));
        } else owner.set(li as number, bi);
      }
      if (lines.length > n) out.push(bad(`Bracket ${bi + 1} names more lines than the list has.`, `/brackets/${bi}/lines`));
    });
  }
  return out;
}

/** Which bracket each line is in (the first, if a hostile definition repeats a line; the shape check refuses that). */
function bracketsOf(body: TermListBody): Map<number, number> {
  const owner = new Map<number, number>();
  (body.brackets ?? []).forEach((b, bi) => {
    for (const li of b.lines) if (!owner.has(li)) owner.set(li, bi);
  });
  return owner;
}

/** `{total, lines: [{index, amount, skipped}]}` (Decs as they are), or POISON. Fills `trace.lines`. */
export function evalTermList(s: Session, body: TermListBody, data: unknown, trace: RuleTrace): unknown {
  const ctx = s.ctx;
  const owner = bracketsOf(body);
  const bracketPassed = new Map<number, boolean>();
  const traceLines: NonNullable<RuleTrace['lines']> = [];
  trace.lines = traceLines;
  const lines: { index: number; amount: Dec; skipped: boolean }[] = [];
  let total = Dec.ZERO;
  let failed = false;
  const places = body.round;
  for (let i = 0; i < body.lines.length; i++) {
    if (s.stopped) return POISON;
    const line = body.lines[i];
    const base = `/lines/${i}`;
    ctx.tick(1, base);
    // A line inside a bracket runs only when both pass; the bracket is asked first and once.
    let reason: 'when' | 'bracket' | undefined;
    const b = owner.get(i);
    if (b !== undefined) {
      let ok = bracketPassed.get(b);
      if (ok === undefined) {
        const w = s.run(body.brackets![b].when, data, `/brackets/${b}/when`);
        if (w === POISON) {
          failed = true;
          continue;
        }
        ok = truthy(w);
        bracketPassed.set(b, ok);
      }
      if (!ok) reason = 'bracket';
    }
    if (reason === undefined && line.when !== undefined) {
      const w = s.run(line.when, data, `${base}/when`);
      if (w === POISON) {
        failed = true;
        continue;
      }
      if (!truthy(w)) reason = 'when';
    }
    if (reason !== undefined) {
      lines.push({ index: i, amount: Dec.ZERO, skipped: true });
      traceLines.push({ index: i, amount: 0, skipped: true, reason });
      continue;
    }
    const src = s.run(line.source, data, `${base}/source`);
    const sd = src === POISON ? null : ctx.num(src, `${base}/source`);
    let md: Dec | null = Dec.ONE;
    if (line.multiplier !== undefined) {
      const m = s.run(line.multiplier, data, `${base}/multiplier`);
      md = m === POISON ? null : ctx.num(m, `${base}/multiplier`);
    }
    if (sd === null || md === null || s.stopped) {
      failed = true;
      continue;
    }
    let amount: Dec;
    try {
      amount = sd.mul(md);
      if (line.sign === -1) amount = amount.neg();
      if (places !== null && places !== undefined) amount = amount.round(places);
      total = total.add(amount);
    } catch (e) {
      if (!(e instanceof DecError)) throw e;
      ctx.fail(e.code === 'limit' ? 'limit' : e.code === 'division_by_zero' ? 'division_by_zero' : 'invalid_argument', e.message, base);
      failed = true;
      continue;
    }
    lines.push({ index: i, amount, skipped: false });
    traceLines.push({ index: i, amount: amount.toNumber(), skipped: false });
  }
  if (failed || s.stopped) return POISON;
  return { total, lines };
}
