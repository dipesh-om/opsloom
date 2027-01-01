// Rules in forms (Track R Task 57): where a form definition can call a rule, the usages a published version records, the rules a
// definition response carries, the date its rules are read as of, and the RuleCallerCheck of the `form_version` consumer kind.
import { createHash } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { collectRuleCalls } from '@wb/logic';
import { todayIn as formsTodayIn, parseDateTime, parseIsoDate } from '@wb/forms/logic';
import type { Problem, RuleDefinition, TableRulesDTO } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { bindingProblems, type CallerBreak, type FollowingUsage, type NewVersion, MAX_CALLERS_CHECKED, RuleCallerChecks } from '../rules/caller-checks';
import { calleesOf } from '../rules/rule-resolver';
import { publishedRuleVersions, TABLE_RULES_MAX_RULES } from '../rules/rule-explain.service';
import type { UsageRef } from '../rules/usages';
import { isRecord } from '@wb/types';

const expressionBinding = (expr: unknown, key: string, decls: RuleDefinition['inputs']): Problem[] =>
  bindingProblems({ kind: 'expression', body: expr } as unknown as RuleDefinition, key, decls);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** One expression of a form definition that can call a rule, with where it sits (a dotted path from the definition). */
export interface FormExpr {
  path: string;
  expr: unknown;
}

/**
 * Every expression of a stored definition that is evaluated with rules available: section and field conditions
 * (`visible_if`, `required_if`, `read_only_if`), a computed field's `rules.expression` (also inside a group) and an action's
 * `when`. Tolerant of a malformed definition (it yields what it can read).
 */
export function formExprs(definition: unknown): FormExpr[] {
  const out: FormExpr[] = [];
  const add = (path: string, expr: unknown): void => {
    if (expr !== undefined && expr !== null) out.push({ path, expr });
  };
  const field = (f: unknown, base: string): void => {
    if (!isRecord(f)) return;
    const at = `${base}.${String(f.key)}`;
    add(`${at}.visible_if`, f.visible_if);
    add(`${at}.required_if`, f.required_if);
    add(`${at}.read_only_if`, f.read_only_if);
    if (isRecord(f.rules)) add(`${at}.rules.expression`, f.rules.expression);
    for (const sub of list(f.fields)) field(sub, `${at}.fields`);
  };
  if (!isRecord(definition)) return out;
  for (const sec of list(definition.sections)) {
    if (!isRecord(sec)) continue;
    add(`sections.${String(sec.id)}.visible_if`, sec.visible_if);
    for (const f of list(sec.fields)) field(f, `sections.${String(sec.id)}.fields`);
  }
  for (const a of list(definition.actions)) if (isRecord(a)) add(`actions.${String(a.id)}.when`, a.when);
  return out;
}

/** The rules a definition calls, one usage per call (`form_version` consumer); a call without a pin follows the rule in force. */
export function formRuleRefs(definition: unknown): UsageRef[] {
  const refs: UsageRef[] = [];
  for (const e of formExprs(definition)) {
    for (const c of collectRuleCalls({ kind: 'expression', body: e.expr } as Pick<RuleDefinition, 'kind' | 'body'>)) {
      refs.push({ ruleKey: c.key, path: `${e.path}${c.path}`, pin: c.version ?? null });
    }
  }
  return refs;
}

/** The distinct rules (with pins) a definition calls, as roots to resolve. */
export function formRuleRoots(definition: unknown): { key: string; version?: number }[] {
  const seen = new Map<string, { key: string; version?: number }>();
  for (const r of formRuleRefs(definition)) seen.set(`${r.ruleKey}|${r.pin ?? ''}`, r.pin === null ? { key: r.ruleKey } : { key: r.ruleKey, version: r.pin });
  return [...seen.values()];
}

/**
 * The date a form's rules are read as of: the value of `settings.as_of_field` when the field is in the (access-resolved)
 * definition and holds a valid date or datetime (a datetime is read in `timeZone`), else today in `timeZone`. `value` is what
 * the caller submitted for the field; the caller checks the cleaned value against the date used, so a field the validator
 * drops or rewrites (read-only, hidden) cannot move the date.
 */
export function formAsOf(
  definition: { settings?: { as_of_field?: string | null }; sections: { fields: { key: string; type?: string }[] }[] },
  value: unknown,
  timeZone: string,
  now: Date,
): string {
  const today = formsTodayIn(now, timeZone);
  const key = definition.settings?.as_of_field;
  if (key === undefined || key === null) return today;
  const f = definition.sections.flatMap((s) => s.fields).find((x) => x.key === key);
  if (!f || (f.type !== 'date' && f.type !== 'datetime') || typeof value !== 'string') return today;
  if (f.type === 'date') return parseIsoDate(value) ? value : today;
  const ms = parseDateTime(value.replace(/^ +| +$/g, '')); // as the validator reads it (no zone means UTC)
  return ms === null ? today : formsTodayIn(new Date(ms), timeZone);
}

/** The date of a cleaned `as_of_field` value (a date, or a datetime read in `timeZone`), or null when it holds none. */
export function dateOfValue(type: string | undefined, value: unknown, timeZone: string): string | null {
  if (typeof value !== 'string') return null;
  if (type === 'date') return parseIsoDate(value) ? value : null;
  const ms = parseDateTime(value.replace(/^ +| +$/g, ''));
  return ms === null ? null : formsTodayIn(new Date(ms), timeZone);
}

/**
 * The published rule versions the definition calls and their callees (a followed rule: its newest published versions, so a
 * browser can evaluate any date; a pinned call: that version), ordered by key then version. Empty when it calls none.
 */
export async function formRules(tx: Transaction<DB>, ws: string, definition: unknown): Promise<TableRulesDTO['rules']> {
  const queue = formRuleRoots(definition);
  const out = new Map<string, TableRulesDTO['rules'][number]>();
  const seen = new Set<string>();
  const keys = new Set<string>();
  while (queue.length > 0) {
    const ref = queue.shift()!;
    const id = `${ref.key}|${ref.version ?? '*'}`;
    if (seen.has(id)) continue;
    seen.add(id);
    keys.add(ref.key);
    if (keys.size > TABLE_RULES_MAX_RULES) break;
    for (const v of await publishedRuleVersions(tx, ws, ref)) {
      const k = `${v.key}|${v.versionNo}`;
      if (out.has(k)) continue;
      // a code rule is never sent to a browser (its source stays on the server; an expression cannot call it anyway)
      if (v.definition.kind === 'code') continue;
      out.set(k, v);
      for (const callee of calleesOf(v.definition.body)) queue.push(callee);
    }
  }
  return [...out.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.versionNo - b.versionNo));
}

/** The published versions a publish check can see for a call: `key|pin` (pin empty for a followed rule), newest first. */
export type CalledVersions = ReadonlyMap<string, readonly { versionNo: number; definition: RuleDefinition }[]>;
export const calledKey = (key: string, pin: number | null | undefined): string => `${key}|${pin ?? ''}`;

/**
 * What a publish checks about each rule a definition calls (the workflow publish does the same for its calls): a published
 * version exists (the pinned one, or any for a followed rule), and a followed call gives the inputs the newest version declares
 * (no unknown name, no missing required input). Types are not checked: a form has no column types to compare. Pure.
 */
export function formCalledRuleProblems(definition: unknown, versions: CalledVersions): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  for (const e of formExprs(definition)) {
    for (const c of collectRuleCalls({ kind: 'expression', body: e.expr } as Pick<RuleDefinition, 'kind' | 'body'>)) {
      const at = `${e.path}${c.path}`;
      const found = versions.get(calledKey(c.key, c.version ?? null)) ?? [];
      if (found.length === 0) {
        out.push({ path: at, message: `Rule "${c.key}" ${c.version === undefined ? 'has no published version' : `has no published version ${c.version}`}` });
        continue;
      }
      if (found.some((v) => v.definition.kind === 'code')) {
        out.push({ path: at, message: `Rule "${c.key}" is a code rule, which a form cannot call` });
        continue;
      }
      if (c.version !== undefined) continue;
      for (const p of expressionBinding(e.expr, c.key, found[0]!.definition.inputs)) {
        if (p.path === c.path) out.push({ path: at, message: p.message });
      }
    }
  }
  const seen = new Set<string>();
  return out.filter((p) => (seen.has(`${p.path}|${p.message}`) ? false : (seen.add(`${p.path}|${p.message}`), true)));
}

const sig = (p: Problem): string => `${p.code}|${p.path ?? ''}|${p.message}`;

/** The problems the form's calls to `next.key` (no pin) have with the new version that they did not have with the one it follows. Pure. */
export function formCallerProblems(definition: unknown, next: NewVersion): Problem[] {
  const out: Problem[] = [];
  for (const e of formExprs(definition)) {
    const follows = collectRuleCalls({ kind: 'expression', body: e.expr } as Pick<RuleDefinition, 'kind' | 'body'>).some((c) => c.key === next.key && c.version === undefined);
    if (!follows) continue;
    const seen = new Set((next.previous ? expressionBinding(e.expr, next.key, next.previous.inputs) : []).map(sig));
    out.push(...expressionBinding(e.expr, next.key, next.definition.inputs).filter((p) => !seen.has(sig(p))).map((p) => ({ ...p, path: `${e.path}${p.path ?? ''}` })));
  }
  return out;
}

/**
 * The RuleCallerCheck entry of the `form_version` kind: a new version of a rule is checked against every form version whose
 * conditions and computed expressions follow it (no pin): calls that no longer bind the rule's inputs are breaks.
 */
@Injectable()
export class FormCallerChecks implements OnModuleInit {
  constructor(private readonly callers: RuleCallerChecks) {}

  onModuleInit(): void {
    this.callers.register('form_version', (tx, ws, usages, next) => this.versions(tx, ws, usages, next));
  }

  async versions(tx: Transaction<DB>, ws: string, usages: FollowingUsage[], next: NewVersion): Promise<CallerBreak[]> {
    // Only versions still published are re-checked: an archived one keeps its usages for the record but cannot block a rule publish.
    const all = [...new Set(usages.map((u) => u.consumerId))];
    const live = all.length === 0 ? [] : await tx.selectFrom('form_versions').select('id').where('workspace_id', '=', ws).where('id', 'in', all).where('status', '=', 'published').execute();
    const ids = live.map((r) => r.id as string);
    if (ids.length > MAX_CALLERS_CHECKED) {
      return [{ kind: 'form_version', id: ids[0]!, path: '', problems: [{ level: 'error', code: 'limit', message: `More than ${MAX_CALLERS_CHECKED} form versions call this rule; they cannot all be re-checked.` }] }];
    }
    const out: CallerBreak[] = [];
    for (const id of ids) {
      const row = await tx.selectFrom('form_versions').select(['definition', 'status']).where('workspace_id', '=', ws).where('id', '=', id).executeTakeFirst();
      if (!row || row.status !== 'published') continue; // a deleted or archived version no longer runs for new submissions
      const problems = formCallerProblems(row.definition, next).filter((p) => p.level === 'error');
      if (problems.length > 0) out.push({ kind: 'form_version', id, path: usages.find((u) => u.consumerId === id)?.consumerPath ?? '', problems: problems.slice(0, 50) });
    }
    return out;
  }
}

/** A hash of the rule versions a form calls (`key@version`, sorted): equal while the same versions are in force. */
export function rulesVersionOf(rules: readonly { key: string; versionNo: number }[]): string {
  const ids = rules.map((r) => `${r.key}@${r.versionNo}`).sort();
  return createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 16);
}

const varPath = (v: unknown): string | null => (typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null);

function collectVarPaths(expr: unknown, out: Set<string>): void {
  if (Array.isArray(expr)) {
    for (const e of expr) collectVarPaths(e, out);
    return;
  }
  if (!isRecord(expr)) return;
  for (const [op, arg] of Object.entries(expr)) {
    if (op === 'var') {
      const p = varPath(arg);
      if (p !== null) out.add(p);
    } else collectVarPaths(arg, out);
  }
}

/** Every field of a list, its group sub-fields included (any depth). */
function allFields(fields: unknown[]): Record<string, unknown>[] {
  return fields.filter(isRecord).flatMap((f) => [f, ...allFields(list(f.fields))]);
}

/**
 * The columns each computed field of a definition reads: a `form.<field>` that binds a column, and `row.<column>`, anywhere in its
 * expression (also in a rule call's inputs). A field with no column read is absent. Tolerant of a malformed definition.
 */
export function computedColumnReads(definition: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!isRecord(definition)) return out;
  const fields = allFields(list(definition.sections).flatMap((sec) => (isRecord(sec) ? list(sec.fields) : [])));
  const columnOf = new Map(fields.filter((f) => typeof f.column === 'string').map((f) => [String(f.key), String(f.column)]));
  for (const f of fields) {
    if (f.type !== 'computed' || !isRecord(f.rules) || f.rules.expression === undefined) continue;
    const paths = new Set<string>();
    collectVarPaths(f.rules.expression, paths);
    const cols = new Set<string>();
    for (const p of paths) {
      const [head, name] = p.split('.');
      if (name === undefined) continue;
      if (head === 'form' && columnOf.has(name)) cols.add(columnOf.get(name)!);
      else if (head === 'row') cols.add(name);
    }
    if (cols.size > 0) out.set(String(f.key), cols);
  }
  return out;
}

/**
 * The definition with `serverOnly: true` on every computed field that reads a column in `hidden` (hidden from some role that can open the
 * form), and no `serverOnly` anywhere else: what a client sent for the flag never counts. Returns the same object when nothing changes.
 */
export function markServerOnly<T extends { sections: { fields: { key: string; serverOnly?: boolean }[] }[] }>(definition: T, hidden: ReadonlySet<string>): T {
  const reads = computedColumnReads(definition);
  const serverOnly = new Set([...reads].filter(([, cols]) => [...cols].some((c) => hidden.has(c))).map(([k]) => k));
  let changed = false;
  type F = { key: string; serverOnly?: boolean; fields?: F[] };
  const mark = (f: F): F => {
    const want = serverOnly.has(f.key);
    const subs = Array.isArray(f.fields) ? f.fields.map(mark) : undefined;
    const subsChanged = subs !== undefined && subs.some((x, i) => x !== f.fields![i]);
    if ((f.serverOnly === true) === want && !subsChanged) return f;
    changed = true;
    const { serverOnly: _drop, ...rest } = f;
    return { ...rest, ...(subsChanged ? { fields: subs } : {}), ...(want ? { serverOnly: true } : {}) };
  };
  const sections = definition.sections.map((sec) => ({ ...sec, fields: sec.fields.map(mark) }));
  return changed ? { ...definition, sections } : definition;
}
