// Pure edits of a term list body: add, move and remove lines, with the brackets' line indexes kept pointing at the same
// lines (a bracket holds line indexes, so every reorder renumbers them). Browser-safe: types only.
import type { TermListBody } from "@wb/types";

type Line = TermListBody["lines"][number];
type Bracket = NonNullable<TermListBody["brackets"]>[number];

const sortedUnique = (xs: number[]) => [...new Set(xs)].sort((a, b) => a - b);
const withBrackets = (body: TermListBody, brackets: Bracket[]): TermListBody => {
  const rest: TermListBody = { lines: body.lines, round: body.round };
  return brackets.length === 0 && body.brackets === undefined ? rest : { ...rest, brackets };
};

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** True when `body` has the shape the edit functions rely on: object lines, and brackets (if any) as objects with array lines. */
export function isTermListShape(body: unknown): body is TermListBody {
  if (!isObj(body) || !Array.isArray(body.lines) || !body.lines.every(isObj)) return false;
  if (body.brackets === undefined) return true;
  return Array.isArray(body.brackets) && body.brackets.every((b) => isObj(b) && Array.isArray(b.lines));
}

export function emptyTermList(): TermListBody {
  return { lines: [], round: 2 };
}

function newLine(): Line {
  // A bare number is a valid source at run time; the declared JsonLogic type is narrower.
  return { sign: 1, source: 0 as unknown as Line["source"] };
}

/** Appends a line (or inserts it at `at`); a bracket line index at or after `at` moves down by one. */
export function addLine(body: TermListBody, line: Line = newLine(), at: number = body.lines.length): TermListBody {
  const i = Math.max(0, Math.min(at, body.lines.length));
  const lines = [...body.lines.slice(0, i), line, ...body.lines.slice(i)];
  if (body.brackets === undefined) return { ...body, lines };
  return { ...body, lines, brackets: body.brackets.map((b) => ({ ...b, lines: b.lines.map((l) => (l >= i ? l + 1 : l)) })) };
}

/** Moves line `from` so it ends at index `to`; the brackets follow their lines. */
export function moveLine(body: TermListBody, from: number, to: number): TermListBody {
  const n = body.lines.length;
  if (from < 0 || from >= n || to < 0 || to >= n || from === to) return body;
  const order = body.lines.map((_, i) => i);
  order.splice(to, 0, ...order.splice(from, 1));
  // order[newIndex] = oldIndex; the inverse says where each old line went.
  const where = new Map(order.map((old, now) => [old, now]));
  const lines = order.map((old) => body.lines[old] as Line);
  if (body.brackets === undefined) return { ...body, lines };
  return { ...body, lines, brackets: body.brackets.map((b) => ({ ...b, lines: sortedUnique(b.lines.map((l) => where.get(l) ?? l)) })) };
}

/** Removes a line; it leaves every bracket and the indexes after it move up by one. */
export function removeLine(body: TermListBody, at: number): TermListBody {
  if (at < 0 || at >= body.lines.length) return body;
  const lines = body.lines.filter((_, i) => i !== at);
  if (body.brackets === undefined) return { ...body, lines };
  return { ...body, lines, brackets: body.brackets.map((b) => ({ ...b, lines: b.lines.filter((l) => l !== at).map((l) => (l > at ? l - 1 : l)) })) };
}

export function setLine(body: TermListBody, at: number, patch: Partial<Line>): TermListBody {
  return { ...body, lines: body.lines.map((l, i) => (i === at ? { ...l, ...patch } : l)) };
}

/** Removes a key from a line (an optional field set back to empty). */
export function clearLineField(body: TermListBody, at: number, key: "multiplier" | "when" | "label"): TermListBody {
  return { ...body, lines: body.lines.map((l, i) => {
    if (i !== at) return l;
    const rest: Line = { ...l };
    delete rest[key];
    return rest;
  }) };
}

export function addBracket(body: TermListBody, when: unknown = true): TermListBody {
  return withBrackets(body, [...(body.brackets ?? []), { lines: [], when: when as Bracket["when"] }]);
}

export function removeBracket(body: TermListBody, at: number): TermListBody {
  return withBrackets(body, (body.brackets ?? []).filter((_, i) => i !== at));
}

export function setBracketWhen(body: TermListBody, at: number, when: unknown): TermListBody {
  return withBrackets(body, (body.brackets ?? []).map((b, i) => (i === at ? { ...b, when: when as Bracket["when"] } : b)));
}

/** Puts a line in or takes it out of a bracket; putting it in removes it from every other bracket. */
export function toggleLineInBracket(body: TermListBody, bracket: number, line: number): TermListBody {
  const adding = !(body.brackets?.[bracket]?.lines.includes(line) ?? false);
  return withBrackets(
    body,
    (body.brackets ?? []).map((b, i) => {
      if (i !== bracket) return adding ? { ...b, lines: b.lines.filter((l) => l !== line) } : b;
      return { ...b, lines: adding ? sortedUnique([...b.lines, line]) : b.lines.filter((l) => l !== line) };
    }),
  );
}

export function setRound(body: TermListBody, round: number | null): TermListBody {
  return { ...body, round };
}
