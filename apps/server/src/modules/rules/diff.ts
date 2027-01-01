import { printExpr } from '@wb/logic';
import type { RuleDiffDTO, RuleKind } from '@wb/types';
import { isRecord } from '@wb/types';

/** What the diff reads of a version: its kind and content (a draft included). */
export interface DiffSide {
  kind: RuleKind;
  inputs: Record<string, unknown>;
  params: Record<string, unknown>;
  body: unknown;
  output: unknown;
}

/** The most rows or lines a diff lists, so a hostile table cannot make a huge response. */
const MAX_DIFF_CHANGES = 1000;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A declaration's value when only that changed (`15 → 20`), otherwise both whole declarations. */
function declChanges(a: Record<string, unknown>, b: Record<string, unknown>, valueOnly: boolean): { name: string; before: unknown; after: unknown }[] {
  const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const out: { name: string; before: unknown; after: unknown }[] = [];
  for (const name of names) {
    const x = Object.hasOwn(a, name) ? a[name] : null;
    const y = Object.hasOwn(b, name) ? b[name] : null;
    if (same(x, y)) continue;
    if (valueOnly && isRecord(x) && isRecord(y) && same({ ...x, value: 0 }, { ...y, value: 0 })) out.push({ name, before: x.value ?? null, after: y.value ?? null });
    else out.push({ name, before: x, after: y });
  }
  return out;
}

function listChanges(a: unknown, b: unknown): { index: number; before: unknown; after: unknown }[] {
  const x = Array.isArray(a) ? a : [];
  const y = Array.isArray(b) ? b : [];
  const out: { index: number; before: unknown; after: unknown }[] = [];
  for (let i = 0; i < Math.max(x.length, y.length) && out.length < MAX_DIFF_CHANGES; i++) {
    const before = i < x.length ? x[i] : null;
    const after = i < y.length ? y[i] : null;
    if (!same(before, after)) out.push({ index: i, before, after });
  }
  return out;
}

function text(body: unknown): string {
  try {
    return printExpr(body);
  } catch {
    return JSON.stringify(body ?? null);
  }
}

const field = (body: unknown, name: string): unknown => (isRecord(body) ? body[name] : undefined);
const source = (body: unknown): string => (typeof field(body, 'source') === 'string' ? (field(body, 'source') as string) : '');

/**
 * A readable comparison of two versions (spec §9): params and inputs by name (a param that only changed its value shows
 * the value), the output, and the body by kind (text through `printExpr`, rows, lines, or the code). `a` and `b` are
 * version numbers, null for the draft. Pure; never throws on a malformed body.
 */
export function diffVersions(a: number | null, b: number | null, from: DiffSide, to: DiffSide): RuleDiffDTO {
  const kind = to.kind;
  let body: RuleDiffDTO['body'];
  if (kind === 'code') body = { kind: 'code', before: source(from.body), after: source(to.body) };
  else if (kind === 'decision_table') body = { kind: 'rows', changes: listChanges(field(from.body, 'rows'), field(to.body, 'rows')) };
  else if (kind === 'term_list') body = { kind: 'lines', changes: listChanges(field(from.body, 'lines'), field(to.body, 'lines')) };
  else body = { kind: 'text', before: text(from.body), after: text(to.body) };
  return {
    a,
    b,
    params: declChanges(from.params, to.params, true),
    inputs: declChanges(from.inputs, to.inputs, false),
    output: same(from.output, to.output) ? null : { before: from.output ?? null, after: to.output ?? null },
    body,
  };
}
