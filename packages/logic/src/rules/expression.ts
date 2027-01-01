// The expression kind (spec §5.2): the body is one expression, evaluated in strict mode.
import type { Session } from '../eval/evaluate.ts';

/** The value of the body (Decs as they are) or POISON. */
export function evalExpression(s: Session, body: unknown, data: unknown): unknown {
  return s.run(body, data, '');
}

/** Every expression a definition holds, with the JSON pointer of its place in the body (tables and term lists have many). */
export function expressionsOf(def: { kind: string; body: unknown }): { expr: unknown; path: string }[] {
  const out: { expr: unknown; path: string }[] = [];
  const body = def.body as Record<string, unknown> | null;
  if (def.kind === 'expression') return [{ expr: def.body, path: '' }];
  if (body === null || typeof body !== 'object') return out;
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  if (def.kind === 'decision_table') {
    arr(body.inputs).forEach((inp, i) => out.push({ expr: (inp as { expr?: unknown } | null)?.expr, path: `/inputs/${i}/expr` }));
    arr(body.rows).forEach((row, r) => {
      const rr = row as { tests?: unknown; outputs?: unknown } | null;
      arr(rr?.tests).forEach((cell, c) => {
        if (cell === null || typeof cell !== 'object') return;
        const op = Object.keys(cell)[0];
        arr((cell as Record<string, unknown>)[op]).forEach((x, j) => out.push({ expr: x, path: `/rows/${r}/tests/${c}/${op}/${j}` }));
      });
      arr(rr?.outputs).forEach((x, o) => out.push({ expr: x, path: `/rows/${r}/outputs/${o}` }));
    });
    arr(body.default).forEach((x, o) => out.push({ expr: x, path: `/default/${o}` }));
  } else if (def.kind === 'term_list') {
    arr(body.lines).forEach((line, i) => {
      const l = line as { source?: unknown; multiplier?: unknown; when?: unknown } | null;
      out.push({ expr: l?.source, path: `/lines/${i}/source` });
      if (l?.multiplier !== undefined) out.push({ expr: l.multiplier, path: `/lines/${i}/multiplier` });
      if (l?.when !== undefined) out.push({ expr: l.when, path: `/lines/${i}/when` });
    });
    arr(body.brackets).forEach((b, i) => out.push({ expr: (b as { when?: unknown } | null)?.when, path: `/brackets/${i}/when` }));
  }
  return out;
}
