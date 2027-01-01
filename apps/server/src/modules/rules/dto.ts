// Row → DTO mappers, draft defaults and the content hash for the rules module (Track R Task 22).
import { RuleDefinitionSchema, type RuleDefinition, type RuleKind, type RuleVersionDTO } from '@wb/types';
import { validateRule } from '@wb/logic';
import type { Problem } from '@wb/types';
import { createHash } from 'node:crypto';
import type { Selectable } from 'kysely';
import type { RuleVersions } from '../../db/schema.generated';
import { canonicalJson } from '../../common/canonical-json';

type VersionRow = Selectable<RuleVersions>;

/** What a draft holds besides its kind: the fields `RuleDraftSaveRequest` replaces as a whole. */
export interface DraftContent {
  inputs: RuleVersionDTO['inputs'];
  params: RuleVersionDTO['params'];
  body: unknown;
  output: RuleVersionDTO['output'];
  tests: RuleVersionDTO['tests'];
}

/**
 * How deep a draft save request's JSON may nest before it is refused (422 `validation_failed`) without being looked
 * at. Far above anything a rule can use (`LOGIC_LIMITS.depth` 64, reported as a problem by `validateRule`), and low
 * enough that nothing recursive (zod's `RuleTypeSchema`, the hash, `JSON.stringify`, the jsonb parser) overflows.
 */
export const DRAFT_MAX_JSON_DEPTH = 256;

/** True when `v` nests deeper than `max` (arrays and objects); iterative, so any depth is safe to ask about. */
export function nestsDeeperThan(v: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[v, 0]];
  while (stack.length > 0) {
    const [x, d] = stack.pop()!;
    if (x === null || typeof x !== 'object') continue;
    if (d >= max) return true;
    for (const c of Array.isArray(x) ? x : Object.values(x)) if (c !== null && typeof c === 'object') stack.push([c, d + 1]);
  }
  return false;
}

/** The calendar date (YYYY-MM-DD) of `at` in IANA zone `tz`; a missing or unknown zone is UTC (spec §5.6 "today"). */
export function todayIn(tz: string | null | undefined, at: Date = new Date()): string {
  const fmt = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  if (!tz) return fmt('UTC');
  try {
    return fmt(tz);
  } catch {
    return fmt('UTC');
  }
}

/** Is `v` a real calendar date, YYYY-MM-DD, in 1900..2999 (what a rule's effective date may be)? */
export function isCalendarDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900 || y > 2999) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

/** The empty draft a new rule starts with: valid for its kind, no problems. */
export function defaultDraft(kind: RuleKind): DraftContent {
  switch (kind) {
    case 'expression':
      return { inputs: {}, params: {}, body: { '+': [0, 0] }, output: { type: 'number' }, tests: [] };
    case 'decision_table':
      return {
        inputs: {},
        params: {},
        body: { hitPolicy: 'first', inputs: [], outputs: [{ name: 'result', type: 'text' }], rows: [], default: [''] },
        output: { type: 'text' },
        tests: [],
      };
    case 'term_list':
      return { inputs: {}, params: {}, body: { lines: [], round: 2 }, output: { type: 'currency' }, tests: [] };
    case 'code':
      return { inputs: {}, params: {}, body: { language: 'js', source: '(input, params, h) => 0' }, output: { type: 'number' }, tests: [] };
  }
}

/** Adds `userId` to the draft's editors (a set, in first-edit order). */
export function addEditor(editors: readonly string[], userId: string | null): string[] {
  return userId === null || editors.includes(userId) ? [...editors] : [...editors, userId];
}

/**
 * Does a draft save change anything? True when the content hash differs (canonical JSON of kind, inputs, params, body,
 * output, tests) or a given `name` / `description` differs from the stored one (an absent one is left alone).
 */
export function isEdit(storedHash: string, newHash: string, stored: { name: string; description: string | null }, req: { name?: string; description?: string | null }): boolean {
  return storedHash !== newHash || (req.name !== undefined && req.name !== stored.name) || (req.description !== undefined && req.description !== stored.description);
}

export function definitionOf(kind: RuleKind, c: DraftContent): RuleDefinition {
  return { kind, inputs: c.inputs, params: c.params, body: c.body, output: c.output, tests: c.tests } as RuleDefinition;
}

/** sha256 hex of the canonical (sorted-keys) JSON of the kind and the draft's content. */
export function draftHash(kind: RuleKind, c: DraftContent): string {
  const { inputs, params, body, output, tests } = c;
  return createHash('sha256').update(canonicalJson({ kind, inputs, params, body, output, tests })).digest('hex');
}

/**
 * `validateRule` problems of a draft. Saving never fails on problems, so nothing here throws: a definition the schema
 * refuses comes back as `invalid_definition` problems (validateRule parses first), anything unexpected as one problem.
 */
export function draftProblems(kind: RuleKind, c: DraftContent): Problem[] {
  try {
    return validateRule(definitionOf(kind, c));
  } catch (e) {
    return [{ level: 'error', code: 'invalid_definition', message: `The rule could not be checked: ${(e as Error).message}` }];
  }
}

const isDefinition = (kind: RuleKind, c: DraftContent): boolean => RuleDefinitionSchema.safeParse(definitionOf(kind, c)).success;

export function toRuleVersionDTO(r: VersionRow): RuleVersionDTO {
  return {
    id: r.id,
    ruleId: r.rule_id,
    versionNo: r.version_no,
    status: r.status as RuleVersionDTO['status'],
    effectiveFrom: r.effective_from === null ? null : String(r.effective_from).slice(0, 10),
    inputs: r.inputs as RuleVersionDTO['inputs'],
    params: r.params as RuleVersionDTO['params'],
    body: r.body,
    output: r.output as RuleVersionDTO['output'],
    tests: r.tests as RuleVersionDTO['tests'],
    contentHash: r.content_hash,
    editedBy: r.edited_by,
    editedAt: iso(r.edited_at) as string,
    publishedBy: r.published_by,
    publishedAt: iso(r.published_at),
  };
}
