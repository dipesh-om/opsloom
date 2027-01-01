import { collectRuleCalls, validateRule, type RuleVersionLike } from '@wb/logic';
import type { Problem, RuleDefinition, RuleKind, RuleTestsRunDTO, RuleVersionDTO } from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB, RuleVersions } from '../../db/schema.generated';
import type { AuditService } from '../workspace/audit.service';
import { RuleCallerChecks, type CallerBreak, type FollowingUsage } from './caller-checks';
import { definitionOf, isCalendarDate, toRuleVersionDTO, type DraftContent } from './dto';
import type { RuleRecomputeService } from './rule-recompute.service';
import type { RuleRunner } from './rule-runner';
import { runRuleTests } from './tests-runner';
import type { ConsumerKind, RuleUsages, UsageRef } from './usages';

type VersionRow = Selectable<RuleVersions>;

export interface PublishDeps {
  runner: RuleRunner;
  usages: RuleUsages;
  audit: AuditService;
  callers: RuleCallerChecks;
  /** Enqueues the recompute of following calculated columns (Task 30); runs in the publisher's transaction. */
  recompute: Pick<RuleRecomputeService, 'afterPublish' | 'afterRetire'>;
  /** Today in the workspace time zone. */
  today: (tx: Transaction<DB>, workspaceId: string) => Promise<string>;
}

const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}): PlatformError => new PlatformError('conflict', message, { reason, ...extra });

/**
 * The earliest effective date a new version may take (spec §5.6): none for the first published version, else the later
 * of today and the latest published, not-retired version's date. Dates are YYYY-MM-DD, so strings compare as dates.
 */
export function minEffectiveDate(published: readonly { effectiveFrom: string }[], today: string): string | null {
  if (published.length === 0) return null;
  const latest = published.reduce((m, v) => (v.effectiveFrom > m ? v.effectiveFrom : m), '');
  return latest > today ? latest : today;
}

/** Usage rows for the calls in the published versions of a rule: path `v<no>:<pointer in the body>`. */
export function usageRefsOf(versions: readonly { versionNo: number; definition: Pick<RuleDefinition, 'kind' | 'body'> }[]): UsageRef[] {
  return versions.flatMap((v) =>
    collectRuleCalls(v.definition).map((c) => ({ ruleKey: c.key, path: `v${v.versionNo}:${c.path}`, pin: c.version ?? null })),
  );
}

/** Replaces the rule's usages with the calls of its published, not-retired versions (what can still run). */
async function syncRuleUsages(tx: Transaction<DB>, usages: RuleUsages, workspaceId: string, rule: { id: string; kind: string }): Promise<void> {
  const rows = await tx
    .selectFrom('rule_versions')
    .select(['version_no', 'inputs', 'params', 'body', 'output', 'tests'])
    .where('workspace_id', '=', workspaceId)
    .where('rule_id', '=', rule.id)
    .where('status', '=', 'published')
    .execute();
  const refs = usageRefsOf(rows.map((r) => ({ versionNo: r.version_no as number, definition: definitionOf(rule.kind as RuleKind, r as unknown as DraftContent) })));
  await usages.replaceFor(tx, workspaceId, { kind: 'rule', id: rule.id }, refs);
}

/** Did `userId` edit this draft (any editor of it, not only the last)? `edited_by` is checked too, for a draft stored before `editors`. */
export function editedBy(draft: { editors: readonly string[] | null; edited_by: string | null }, userId: string | null): boolean {
  return (userId !== null && (draft.editors ?? []).includes(userId)) || (userId !== null && draft.edited_by === userId);
}

async function lockRule(tx: Transaction<DB>, workspaceId: string, ruleId: string) {
  const rule = await tx.selectFrom('rules').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', ruleId).forUpdate().executeTakeFirst();
  if (!rule) throw new PlatformError('not_found', 'Not found');
  return rule;
}

/**
 * Publishes the rule's draft (spec §6.4, Track R Task 26) in the caller's transaction. `publish_rules` is the route's
 * guard; the rest runs here in this order and the first failure stops:
 * four-eyes (403: the publisher edited the draft at all) → the draft validates with the resolver's callees (422 `invalid_definition`) → every test passes on the
 * server, and there is at least one (422 `tests_failed`) → the effective date (422 `invalid_effective_date`) → every
 * caller that follows this rule still checks (422 `rule_callers_break`). Then the draft becomes version max + 1, the
 * rule's usages are replaced and `rule.published` is audited. Locks the rule row first, so two publishes of one rule
 * run one after the other, then its callees `for share`; a rule without a draft or an archived rule is 409.
 */
export async function publishRuleVersion(
  tx: Transaction<DB>,
  ctx: TenantContext,
  deps: PublishDeps,
  ruleId: string,
  req: { effectiveFrom: string },
): Promise<RuleVersionDTO> {
  const ws = ctx.workspaceId;
  const rule = await lockRule(tx, ws, ruleId);
  if (rule.archived_at !== null) throw conflict('An archived rule cannot be published', 'archived');
  const draft = await tx
    .selectFrom('rule_versions')
    .selectAll()
    .where('workspace_id', '=', ws)
    .where('rule_id', '=', rule.id)
    .where('status', '=', 'draft')
    .forUpdate()
    .executeTakeFirst();
  if (!draft) throw conflict('The rule has no draft to publish', 'no_draft');
  const kind = rule.kind as RuleKind;
  const content = draft as unknown as DraftContent;
  const definition = definitionOf(kind, content);
  // The rules this version calls, locked `for share`: their publish, retire and archive (which lock them `for update`)
  // wait for this one and this one waits for theirs, so the checks below and their callers check (step 5) never see
  // each other's uncommitted half (a caller published against a callee version that is being replaced, or a pin to a
  // version being retired).
  const calls = collectRuleCalls(definition);
  const calleeKeys = [...new Set(calls.map((c) => c.key))].filter((k) => k !== rule.key).sort();
  const callees =
    calleeKeys.length === 0
      ? []
      : await tx.selectFrom('rules').select(['id', 'key', 'archived_at']).where('workspace_id', '=', ws).where('key', 'in', calleeKeys).orderBy('key').forShare().execute();

  // 1. four-eyes
  const setting = await tx.selectFrom('workspaces').select(sql<string | null>`settings #>> '{rules,publisherMustDiffer}'`.as('v')).where('id', '=', ws).executeTakeFirst();
  const fourEyesOn = setting?.v === 'true';
  if (fourEyesOn && editedBy(draft, ctx.actor.userId)) {
    throw new PlatformError('four_eyes', 'Someone who edited the draft cannot publish it; another publisher must', { lastEditor: draft.edited_by });
  }

  // The effective date has to be a real date before the checks that run as of it; a malformed one is still reported
  // after four-eyes, as step 4's code.
  if (!isCalendarDate(req.effectiveFrom)) throw new PlatformError('invalid_effective_date', 'The effective date is not a date between 1900 and 2999', { reason: 'not_a_date' });

  // 2. the draft validates, against the callees as of the day it takes effect; a new call to an archived rule is an
  // error here too (the usages written in step 7 would refuse it, after the tests)
  const like: RuleVersionLike = { key: rule.key, versionNo: null, definition };
  const source = definition.kind === 'code' ? undefined : await deps.runner.source(tx, ws, like, req.effectiveFrom);
  const problems: Problem[] = validateRule(definition, { ...(source ? { rules: source } : {}), key: rule.key, asOf: req.effectiveFrom }).filter((p) => p.level === 'error');
  const archived = callees.filter((c) => c.archived_at !== null);
  if (archived.length > 0) {
    const used = new Set(
      (
        await tx.selectFrom('rule_usages').select('rule_id').where('workspace_id', '=', ws).where('consumer_kind', '=', 'rule').where('consumer_id', '=', rule.id).execute()
      ).map((u) => u.rule_id),
    );
    const gone = new Set(archived.filter((c) => !used.has(c.id)).map((c) => c.key));
    for (const c of calls) {
      if (gone.has(c.key)) problems.push({ level: 'error', code: 'archived_rule', message: `Rule "${c.key}" is archived; a new version cannot start calling it.`, path: c.path });
    }
  }
  if (problems.length > 0) throw new PlatformError('invalid_definition', 'The draft has errors', { problems: problems.slice(0, 100) });

  // 3. the tests, on the server; none is a failure too. A test without a date runs on the day the version takes effect.
  const report: RuleTestsRunDTO = await runRuleTests((input, asOf) => deps.runner.run(tx, ws, like, input, asOf, { trace: false }), definition.tests, req.effectiveFrom);
  if (definition.tests.length === 0 || report.failed > 0) {
    throw new PlatformError('tests_failed', definition.tests.length === 0 ? 'A rule needs at least one test to be published' : 'Some tests fail', { report, noTests: definition.tests.length === 0 });
  }

  // 4. the effective date
  const today = await deps.today(tx, ws);
  const published = await tx
    .selectFrom('rule_versions')
    .select(['version_no', 'effective_from', 'inputs', 'params', 'body', 'output', 'tests'])
    .where('workspace_id', '=', ws)
    .where('rule_id', '=', rule.id)
    .where('status', '=', 'published')
    .orderBy('version_no', 'desc')
    .execute();
  const min = minEffectiveDate(published.map((v) => ({ effectiveFrom: String(v.effective_from).slice(0, 10) })), today);
  if (min !== null && req.effectiveFrom < min) {
    throw new PlatformError('invalid_effective_date', `A new version cannot start before ${min}`, { min });
  }

  // 5. callers that follow this rule
  const top = await tx
    .selectFrom('rule_versions')
    .select((eb) => eb.fn.max('version_no').as('n'))
    .where('workspace_id', '=', ws)
    .where('rule_id', '=', rule.id)
    .executeTakeFirst();
  const versionNo = (top?.n ?? 0) + 1;
  const following = await tx
    .selectFrom('rule_usages')
    .select(['consumer_kind', 'consumer_id', 'consumer_path'])
    .where('workspace_id', '=', ws)
    .where('rule_id', '=', rule.id)
    .where('follows', '=', true)
    .limit(5001)
    .execute();
  if (following.length > 5000) {
    throw new PlatformError('rule_callers_break', 'Too many callers follow this rule to re-check them', { callers: [{ kind: 'rule', id: rule.id, path: '', problems: [{ level: 'error', code: 'limit', message: 'More than 5000 callers follow this rule.' }] }] });
  }
  const byKind = new Map<ConsumerKind, FollowingUsage[]>();
  for (const u of following) {
    const k = u.consumer_kind as ConsumerKind;
    byKind.set(k, [...(byKind.get(k) ?? []), { consumerId: u.consumer_id, consumerPath: u.consumer_path }]);
  }
  const previous = published[0] ? definitionOf(kind, published[0] as unknown as DraftContent) : null;
  const broken = await deps.callers.check(tx, ws, byKind, { ruleId: rule.id, key: rule.key, versionNo, definition, asOf: req.effectiveFrom, previous });
  if (broken.length > 0) throw new PlatformError('rule_callers_break', 'Callers of this rule would stop working with this version', { callers: broken.slice(0, 100) });

  // 6. publish: the DB accepts exactly this step (set_config names the version; see 0012 guard_rule_version)
  await sql`select set_config('wb.rule_publish', ${draft.id}, true)`.execute(tx);
  const row: VersionRow = await tx
    .updateTable('rule_versions')
    .set({
      status: 'published',
      version_no: versionNo,
      effective_from: req.effectiveFrom as never,
      published_by: ctx.actor.userId,
      published_at: sql<Date>`now()`,
    })
    .where('workspace_id', '=', ws)
    .where('id', '=', draft.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await sql`select set_config('wb.rule_publish', '', true)`.execute(tx);

  // 7. usages and audit
  await syncRuleUsages(tx, deps.usages, ws, rule);
  await deps.audit.write(tx, ctx, {
    action: 'rule.published',
    targetType: 'rule',
    targetId: rule.id,
    data: { key: rule.key, versionNo, effectiveFrom: req.effectiveFrom, publishedBy: ctx.actor.userId, lastEditor: draft.edited_by, editorCount: draft.editors.length },
  });
  await deps.recompute.afterPublish(tx, ctx, { ruleId: rule.id, key: rule.key, versionNo, effectiveFrom: req.effectiveFrom });
  return toRuleVersionDTO(row);
}

/** The version in force on `date` among published, not-retired versions: latest `effectiveFrom` on or before it; a tie goes to the higher number (spec §5.6). */
export function versionInForce<T extends { versionNo: number; effectiveFrom: string }>(versions: readonly T[], date: string): T | undefined {
  return versions.filter((v) => v.effectiveFrom <= date).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || b.versionNo - a.versionNo)[0];
}

/**
 * Retires a published version that is not yet in force (`effective_from` after today in the workspace zone) and that no
 * consumer pins (spec §5.6; Task 26). Anything else is 409 `conflict` with the reason; an unknown version is 404.
 *
 * Retiring changes what the callers that follow the rule get from the version's effective date on: the version then in
 * force is the one before it (or none). So, after the refusals above, the same caller check as a publish runs with that
 * version as "the new version", as of the retired version's date (spec §6.4 check 5; 422 `rule_callers_break`; a consumer
 * kind with no registered check fails closed as `unchecked`; with no version left in force from that day every follower
 * breaks as `no_version_in_force`). The rows the retired and the remaining versions call are locked `for share` in key
 * order, like publish (da5dab04). The rule row is locked `for update` first, so a caller's publish (which locks this
 * rule `for share`) waits for the retire and then sees its result; the callers' own rows are not locked (that would
 * invert the callee-then-caller order publish uses and deadlock with it). Then the version retires, usages are re-synced,
 * `rule.retired` is audited and `calc_recompute` jobs are enqueued for the following columns from the retired date
 * (`RuleRecomputeService.afterRetire`), all in this transaction.
 */
export async function retireRuleVersion(
  tx: Transaction<DB>,
  ctx: TenantContext,
  deps: Pick<PublishDeps, 'usages' | 'audit' | 'today' | 'callers' | 'recompute'>,
  ruleId: string,
  versionNo: number,
): Promise<RuleVersionDTO> {
  const ws = ctx.workspaceId;
  const rule = await lockRule(tx, ws, ruleId);
  const kind = rule.kind as RuleKind;
  const v = await tx
    .selectFrom('rule_versions')
    .selectAll()
    .where('workspace_id', '=', ws)
    .where('rule_id', '=', rule.id)
    .where('version_no', '=', versionNo)
    .forUpdate()
    .executeTakeFirst();
  if (!v) throw new PlatformError('not_found', 'Not found');
  if (v.status !== 'published') throw conflict('Only a published version can be retired', 'not_published', { status: v.status });
  const effectiveFrom = String(v.effective_from).slice(0, 10);
  const today = await deps.today(tx, ws);
  if (effectiveFrom <= today) throw conflict('A version that is in force or past cannot be retired; publish a newer one instead', 'in_force', { effectiveFrom, today });
  const pinned = await tx
    .selectFrom('rule_usages')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('workspace_id', '=', ws)
    .where('rule_id', '=', rule.id)
    .where('pinned_version_no', '=', versionNo)
    .executeTakeFirstOrThrow();
  if (Number(pinned.n) > 0) throw conflict('A consumer pins this version', 'pinned', { pinnedBy: Number(pinned.n) });

  // What is in force from the retired version's date on, without it. If another version already shadows it on that day
  // (same date, higher number, or a later date does not matter: only the day it starts counts), nothing changes for callers.
  const published = (
    await tx
      .selectFrom('rule_versions')
      .select(['version_no', 'effective_from', 'inputs', 'params', 'body', 'output', 'tests'])
      .where('workspace_id', '=', ws)
      .where('rule_id', '=', rule.id)
      .where('status', '=', 'published')
      .execute()
  ).map((r) => ({ ...r, versionNo: r.version_no as number, effectiveFrom: String(r.effective_from).slice(0, 10) }));
  const shadowed = versionInForce(published, effectiveFrom)?.versionNo !== versionNo;
  const fallback = shadowed ? undefined : versionInForce(published.filter((p) => p.versionNo !== versionNo), effectiveFrom);
  const retiredDef = definitionOf(kind, v as unknown as DraftContent);
  const fallbackDef = fallback ? definitionOf(kind, fallback as unknown as DraftContent) : null;

  // the rules the retired and the remaining versions call, `for share`, in key order (as publish does)
  const calleeKeys = [...new Set([retiredDef, ...(fallbackDef ? [fallbackDef] : [])].flatMap((d) => collectRuleCalls(d).map((c) => c.key)))].filter((k) => k !== rule.key).sort();
  if (calleeKeys.length > 0) await tx.selectFrom('rules').select('id').where('workspace_id', '=', ws).where('key', 'in', calleeKeys).orderBy('key').forShare().execute();

  if (!shadowed) {
    const following = await tx
      .selectFrom('rule_usages')
      .select(['consumer_kind', 'consumer_id', 'consumer_path'])
      .where('workspace_id', '=', ws)
      .where('rule_id', '=', rule.id)
      .where('follows', '=', true)
      .limit(5001)
      .execute();
    if (following.length > 5000) {
      throw new PlatformError('rule_callers_break', 'Too many callers follow this rule to re-check them', { callers: [{ kind: 'rule', id: rule.id, path: '', problems: [{ level: 'error', code: 'limit', message: 'More than 5000 callers follow this rule.' }] }] });
    }
    let broken: CallerBreak[] = [];
    if (following.length > 0) {
      if (fallback && fallbackDef) {
        const byKind = new Map<ConsumerKind, FollowingUsage[]>();
        for (const u of following) {
          const k = u.consumer_kind as ConsumerKind;
          byKind.set(k, [...(byKind.get(k) ?? []), { consumerId: u.consumer_id, consumerPath: u.consumer_path }]);
        }
        broken = await deps.callers.check(tx, ws, byKind, { ruleId: rule.id, key: rule.key, versionNo: fallback.versionNo, definition: fallbackDef, asOf: effectiveFrom, previous: retiredDef });
      } else {
        broken = following.slice(0, 100).map((u) => ({
          kind: u.consumer_kind as ConsumerKind,
          id: u.consumer_id,
          path: u.consumer_path,
          problems: [{ level: 'error' as const, code: 'no_version_in_force', message: `Rule "${rule.key}" would have no version in force from ${effectiveFrom}, so this use would stop working.` }],
        }));
      }
    }
    if (broken.length > 0) throw new PlatformError('rule_callers_break', 'Callers of this rule would stop working without this version', { callers: broken.slice(0, 100) });
  }

  const row = await tx
    .updateTable('rule_versions')
    .set({ status: 'retired' })
    .where('workspace_id', '=', ws)
    .where('id', '=', v.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await syncRuleUsages(tx, deps.usages, ws, rule);
  await deps.audit.write(tx, ctx, {
    action: 'rule.retired',
    targetType: 'rule',
    targetId: rule.id,
    data: { key: rule.key, versionNo, effectiveFrom, retiredBy: ctx.actor.userId },
  });
  if (fallback) await deps.recompute.afterRetire(tx, ctx, { ruleId: rule.id, key: rule.key, versionNo: fallback.versionNo, effectiveFrom, retiredNo: versionNo });
  return toRuleVersionDTO(row);
}
