import { Inject, Injectable } from '@nestjs/common';
import {
  isUuid,
  RULE_KEY_RE,
  type RuleCreateRequest,
  type RuleDetailDTO,
  type RuleDraftSaveDTO,
  type RuleDraftSaveRequest,
  type RuleDiffDTO,
  type RuleDTO,
  type RuleKind,
  type RuleTestsRunDTO,
  type RuleTryDTO,
  type RuleTryRequest,
  type RuleUsageDTO,
  type RuleVersionDTO,
} from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { isHidden } from '../../common/access/column-levels';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound, PlatformError } from '../../common/errors';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB, Rules, RuleVersions } from '../../db/schema.generated';
import { AuditService } from '../workspace/audit.service';
import { collectRuleCalls, type RuleVersionLike } from '@wb/logic';
import { RuleCallerChecks } from './caller-checks';
import { diffVersions, type DiffSide } from './diff';
import { addEditor, defaultDraft, definitionOf, draftHash, draftProblems, isCalendarDate, isEdit, nestsDeeperThan, todayIn, toRuleVersionDTO, type DraftContent } from './dto';
import { RuleRecomputeService } from './rule-recompute.service';
import { publishRuleVersion, retireRuleVersion, type PublishDeps } from './publish';
import { RuleRunner } from './rule-runner';
import { runRuleTests } from './tests-runner';
import { RuleUsages } from './usages';

type RuleRow = Selectable<Rules>;
type VersionRow = Selectable<RuleVersions>;

/** The columns a rule list needs from a non-draft version (no bodies). */
interface VersionStub {
  rule_id: string;
  version_no: number;
  status: string;
  effective_from: string;
  tests_count: number;
}

function assertRuleKey(key: string): void {
  if (!RULE_KEY_RE.test(key)) {
    throw new PlatformError('invalid_key', 'Keys start with a lowercase letter and use a-z, 0-9 and _ (2–41 characters)', {
      pattern: RULE_KEY_RE.source,
    });
  }
}

/**
 * RulesModule (spec §6, §9; Track R Task 22): create, list, get, archive and draft autosave. Permissions
 * (`manage_rules`) are enforced by `@RequirePermission` on the routes; every query here is `workspace_id`-scoped, on
 * top of the tenant wall.
 */
@Injectable()
export class RulesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly runner: RuleRunner,
    private readonly usages: RuleUsages,
    private readonly callers: RuleCallerChecks,
    private readonly recompute: RuleRecomputeService,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
  ) {}

  #publishDeps(): PublishDeps {
    return { runner: this.runner, usages: this.usages, audit: this.audit, callers: this.callers, recompute: this.recompute, today: (tx, ws) => this.today(tx, ws) };
  }

  /** Every rule of the workspace (archived included) by key; `kind` and `q` (case-insensitive on key or name) filter. */
  list(ctx: TenantContext, f: { kind?: RuleKind; q?: string } = {}): Promise<RuleDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      let q = tx.selectFrom('rules').selectAll().where('workspace_id', '=', ctx.workspaceId);
      if (f.kind) q = q.where('kind', '=', f.kind);
      if (f.q) {
        const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        q = q.where((eb) => eb.or([eb('key', 'ilike', like), eb('name', 'ilike', like)]));
      }
      return this.#dtos(tx, ctx, await q.orderBy('key').execute());
    });
  }

  /** `manage_rules`. 409 `duplicate_key` (unique `(ws, key)`), 422 `invalid_key`. Starts with the kind's default draft. */
  create(ctx: TenantContext, req: RuleCreateRequest): Promise<RuleDetailDTO> {
    assertRuleKey(req.key);
    return this.db.withTenant(ctx, (tx) => this.createInTx(tx, ctx, req));
  }

  /**
   * Transaction-composable `create`: NO permission check (the route checks `manage_rules`; a caller of this helper must have checked it, or
   * be a config apply, whose gate has checked). Same errors as `create`. The audit row is written in the caller's transaction. No post-commit work.
   */
  async createInTx(tx: Transaction<DB>, ctx: TenantContext, req: RuleCreateRequest): Promise<RuleDetailDTO> {
    assertTxWorkspace(tx, ctx);
    assertRuleKey(req.key);
    {
      const rule = await tx
        .insertInto('rules')
        .values({
          workspace_id: ctx.workspaceId,
          key: req.key,
          name: req.name,
          kind: req.kind,
          description: req.description ?? null,
          created_by: ctx.actor.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const d = defaultDraft(req.kind);
      await tx
        .insertInto('rule_versions')
        .values({
          workspace_id: ctx.workspaceId,
          rule_id: rule.id,
          status: 'draft',
          inputs: JSON.stringify(d.inputs),
          params: JSON.stringify(d.params),
          body: JSON.stringify(d.body),
          output: JSON.stringify(d.output),
          tests: JSON.stringify(d.tests),
          content_hash: draftHash(req.kind, d),
          edited_by: ctx.actor.userId,
        })
        .execute();
      await this.audit.write(tx, ctx, {
        action: 'rule.created',
        targetType: 'rule',
        targetId: rule.id,
        data: { key: rule.key, kind: rule.kind },
      });
      return this.#detail(tx, ctx, rule);
    }
  }

  /** The rule, its published and retired versions (newest first) and its draft. 404 when it is not this workspace's. */
  get(ctx: TenantContext, ruleId: string): Promise<RuleDetailDTO> {
    return this.db.withTenant(ctx, async (tx) => this.#detail(tx, ctx, await this.#rule(tx, ctx, ruleId)));
  }

  /**
   * `manage_rules`. Replaces the draft as a whole (last edit wins), creating it when there is none; `name` and
   * `description` update the rule. Never fails on problems: `validateRule`'s come back with the draft. An archived rule
   * takes no draft (409 `conflict`, reason `archived`; the `guard_rule_version` trigger backs this up). Calls to other rules
   * are recorded as usages when a version is published, not here: what counts is what can run.
   */
  saveDraft(ctx: TenantContext, ruleId: string, req: RuleDraftSaveRequest): Promise<RuleDraftSaveDTO> {
    return this.db.withTenant(ctx, (tx) => this.saveDraftInTx(tx, ctx, ruleId, req));
  }

  /**
   * Transaction-composable `saveDraft`: NO permission check (the route checks `manage_rules`). Locks the rule row first, then reads the
   * draft. Same errors as `saveDraft`. No post-commit work.
   */
  async saveDraftInTx(tx: Transaction<DB>, ctx: TenantContext, ruleId: string, req: RuleDraftSaveRequest): Promise<RuleDraftSaveDTO> {
    assertTxWorkspace(tx, ctx);
    const rule = await this.#rule(tx, ctx, ruleId, true);
    if (rule.archived_at !== null) throw new PlatformError('conflict', 'An archived rule takes no drafts', { reason: 'archived' });
    const kind = rule.kind as RuleKind;
    const content: DraftContent = { inputs: req.inputs, params: req.params, body: req.body, output: req.output, tests: req.tests };
    const values = {
      inputs: JSON.stringify(content.inputs),
      params: JSON.stringify(content.params),
      body: JSON.stringify(content.body ?? null),
      output: JSON.stringify(content.output),
      tests: JSON.stringify(content.tests),
      content_hash: draftHash(kind, content),
      edited_by: ctx.actor.userId,
      edited_at: sql<Date>`now()`,
    };
    const existing = await tx
      .selectFrom('rule_versions')
      .selectAll()
      .where('workspace_id', '=', ctx.workspaceId)
      .where('rule_id', '=', rule.id)
      .where('status', '=', 'draft')
      .forUpdate()
      .executeTakeFirst();
    // A save that changes nothing (same canonical content, same name and description) is not an edit: it neither
    // touches the row nor adds an editor, so four-eyes (every editor of the draft) is not tripped by a re-save.
    const unchanged = existing !== undefined && !isEdit(existing.content_hash, values.content_hash, { name: rule.name, description: rule.description }, req);
    const row: VersionRow = unchanged
      ? existing
      : existing
        ? await tx
            .updateTable('rule_versions')
            .set({ ...values, editors: addEditor(existing.editors, ctx.actor.userId) })
            .where('workspace_id', '=', ctx.workspaceId)
            .where('id', '=', existing.id)
            .returningAll()
            .executeTakeFirstOrThrow()
        : await tx
            .insertInto('rule_versions')
            .values({ workspace_id: ctx.workspaceId, rule_id: rule.id, status: 'draft', ...values, editors: addEditor([], ctx.actor.userId) })
            .returningAll()
            .executeTakeFirstOrThrow();
    if (!unchanged && (req.name !== undefined || req.description !== undefined)) {
      await tx
        .updateTable('rules')
        .set({
          ...(req.name !== undefined ? { name: req.name } : {}),
          ...(req.description !== undefined ? { description: req.description } : {}),
        })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', rule.id)
        .execute();
    }
    return { draft: toRuleVersionDTO(row), problems: draftProblems(kind, content) };
  }

  /** `manage_rules`. 409 `conflict` while the rule has usages. Archiving an archived rule changes nothing. */
  archive(ctx: TenantContext, ruleId: string): Promise<RuleDTO> {
    return this.db.withTenant(ctx, (tx) => this.archiveInTx(tx, ctx, ruleId));
  }

  /**
   * Transaction-composable `archive`: NO permission check (the route checks `manage_rules`). Locks the rule row first, then counts its
   * usages. Same errors as `archive`; the audit row is written in the caller's transaction. No post-commit work.
   */
  async archiveInTx(tx: Transaction<DB>, ctx: TenantContext, ruleId: string): Promise<RuleDTO> {
    assertTxWorkspace(tx, ctx);
    let rule = await this.#rule(tx, ctx, ruleId, true);
    if (rule.archived_at === null) {
      const usages = await tx
        .selectFrom('rule_usages')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', ctx.workspaceId)
        .where('rule_id', '=', rule.id)
        .executeTakeFirstOrThrow();
      if (Number(usages.n) > 0) {
        throw new PlatformError('conflict', 'This rule is still used; remove it from its callers first', { usageCount: Number(usages.n) });
      }
      rule = await tx
        .updateTable('rules')
        .set({ archived_at: sql<Date>`now()` })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', rule.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.write(tx, ctx, { action: 'rule.archived', targetType: 'rule', targetId: rule.id, data: { key: rule.key } });
    }
    return (await this.#dtos(tx, ctx, [rule]))[0];
  }

  /** `manage_rules`. Runs the draft on `req.input` as of `req.asOf` with a trace; never persists. 409 when there is no draft. */
  tryDraft(ctx: TenantContext, ruleId: string, req: RuleTryRequest): Promise<RuleTryDTO> {
    if (!isCalendarDate(req.asOf)) throw new PlatformError('validation_failed', 'asOf is not a date between 1900 and 2999', { path: 'asOf' });
    if (nestsDeeperThan(req.input, 64)) throw new PlatformError('validation_failed', 'The input nests too deeply', { path: 'input' });
    return this.db.withTenant(ctx, async (tx) => {
      const { like } = await this.draftLike(tx, ctx, ruleId);
      const trace = await this.runner.run(tx, ctx.workspaceId, like, req.input, req.asOf, { trace: true });
      return { value: trace.value ?? null, errors: trace.errors, trace };
    });
  }

  /** `manage_rules`. Runs the draft's saved tests on the server; a test without a date runs as of today in the workspace zone. */
  runDraftTests(ctx: TenantContext, ruleId: string): Promise<RuleTestsRunDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const { like } = await this.draftLike(tx, ctx, ruleId);
      const today = await this.today(tx, ctx.workspaceId);
      return runRuleTests((input, asOf) => this.runner.run(tx, ctx.workspaceId, like, input, asOf, { trace: false }), like.definition.tests, today);
    });
  }

  /** Every consumer of the rule, following or pinned. Any member. 404 for a rule that is not this workspace's. */
  listUsages(ctx: TenantContext, ruleId: string): Promise<RuleUsageDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const rule = await this.#rule(tx, ctx, ruleId);
      // hardening 3: a consumer on a table or column the viewer cannot see keeps its entry but loses its label and owner
      const tables = new Map<string, Promise<Awaited<ReturnType<RowAccessPort['effectiveAccess']>> | null>>();
      const mayView = async (tableId: string, columnKey: string | null): Promise<boolean> => {
        if (!tables.has(tableId)) tables.set(tableId, this.access.effectiveAccess(ctx, tableId).catch((e) => (e instanceof PlatformError && e.code === 'not_found' ? null : Promise.reject(e))));
        const access = await tables.get(tableId)!;
        if (!access || !access.actions.includes('view')) return false;
        return columnKey === null || !isHidden(access.columns, columnKey);
      };
      return this.usages.list(tx, ctx.workspaceId, rule.id, mayView);
    });
  }

  /** A readable comparison of two versions (`a`, `b`: a number or `draft`). 404 when either does not exist. */
  diff(ctx: TenantContext, ruleId: string, a: string, b: string): Promise<RuleDiffDTO> {
    const parse = (v: string): number | null | undefined => (v === 'draft' ? null : /^[1-9]\d{0,8}$/.test(v) ? Number(v) : undefined);
    const na = parse(a);
    const nb = parse(b);
    if (na === undefined || nb === undefined) throw notFound();
    return this.db.withTenant(ctx, async (tx) => {
      const rule = await this.#rule(tx, ctx, ruleId);
      const rows = await tx.selectFrom('rule_versions').selectAll().where('workspace_id', '=', ctx.workspaceId).where('rule_id', '=', rule.id).execute();
      const find = (n: number | null): DiffSide => {
        const row = rows.find((r) => (n === null ? r.status === 'draft' : r.version_no === n));
        if (!row) throw notFound();
        return { kind: rule.kind as RuleKind, inputs: row.inputs as Record<string, unknown>, params: row.params as Record<string, unknown>, body: row.body, output: row.output };
      };
      return diffVersions(na, nb, find(na), find(nb));
    });
  }

  /** `publish_rules`. The §6.4 checks in order, then the draft becomes the next version (see `publishRuleVersion`). */
  publish(ctx: TenantContext, ruleId: string, req: { effectiveFrom: string }): Promise<RuleVersionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#rule(tx, ctx, ruleId); // 404 before anything else
      return publishRuleVersion(tx, ctx, this.#publishDeps(), ruleId, req);
    });
  }

  /**
   * Transaction-composable `publish`: NO permission check (the route checks `publish_rules`). Locks the rule row first (see
   * `publishRuleVersion`). Four-eyes (`settings.rules.publisherMustDiffer`) always applies to `ctx.actor`: there is no option to skip it. A config-apply
   * context carries the applying user's id (`guard_rule_version` rejects a null `published_by`). No post-commit work (the recompute
   * jobs are rows in the caller's transaction).
   */
  publishInTx(tx: Transaction<DB>, ctx: TenantContext, ruleId: string, req: { effectiveFrom: string }): Promise<RuleVersionDTO> {
    assertTxWorkspace(tx, ctx);
    if (!isUuid(ruleId)) throw notFound();
    return publishRuleVersion(tx, ctx, this.#publishDeps(), ruleId, req);
  }

  /** Transaction-composable `retire`: NO permission check (the route checks `publish_rules`). Locks the rule row first. No post-commit work. */
  retireInTx(tx: Transaction<DB>, ctx: TenantContext, ruleId: string, versionNo: number): Promise<RuleVersionDTO> {
    assertTxWorkspace(tx, ctx);
    if (!isUuid(ruleId)) throw notFound();
    return retireRuleVersion(tx, ctx, this.#publishDeps(), ruleId, versionNo);
  }

  /** `publish_rules`. Retires a published version that is not yet in force and not pinned; 409 otherwise. */
  retire(ctx: TenantContext, ruleId: string, versionNo: string): Promise<RuleVersionDTO> {
    if (!/^[1-9]\d{0,8}$/.test(versionNo)) throw notFound();
    return this.db.withTenant(ctx, async (tx) => {
      await this.#rule(tx, ctx, ruleId);
      return retireRuleVersion(tx, ctx, this.#publishDeps(), ruleId, Number(versionNo));
    });
  }

  /** The rule's draft as something runnable; 404 for a rule that is not this workspace's, 409 `conflict` (reason `no_draft`) when there is none. */
  async draftLike(tx: Transaction<DB>, ctx: TenantContext, ruleId: string): Promise<{ like: RuleVersionLike }> {
    const rule = await this.#rule(tx, ctx, ruleId);
    const draft = await tx
      .selectFrom('rule_versions')
      .selectAll()
      .where('workspace_id', '=', ctx.workspaceId)
      .where('rule_id', '=', rule.id)
      .where('status', '=', 'draft')
      .executeTakeFirst();
    if (!draft) throw new PlatformError('conflict', 'The rule has no draft', { reason: 'no_draft' });
    return { like: { key: rule.key, versionNo: null, definition: definitionOf(rule.kind as RuleKind, draft as unknown as DraftContent) } };
  }

  /** Today in the workspace's time zone (`settings.timezone`, else UTC): the date that picks the version in force. */
  async today(tx: Transaction<DB>, workspaceId: string): Promise<string> {
    return todayIn(await this.zone(tx, workspaceId));
  }

  /** The workspace's `settings.timezone`, or null (UTC). */
  async zone(tx: Transaction<DB>, workspaceId: string): Promise<string | null> {
    const r = await tx.selectFrom('workspaces').select(sql<string | null>`settings ->> 'timezone'`.as('tz')).where('id', '=', workspaceId).executeTakeFirst();
    return r?.tz ?? null;
  }

  async #rule(tx: Transaction<DB>, ctx: TenantContext, ruleId: string, lock = false): Promise<RuleRow> {
    if (!isUuid(ruleId)) throw notFound();
    let q = tx.selectFrom('rules').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', ruleId);
    if (lock) q = q.forUpdate();
    const rule = await q.executeTakeFirst();
    if (!rule) throw notFound();
    return rule;
  }

  async #detail(tx: Transaction<DB>, ctx: TenantContext, rule: RuleRow): Promise<RuleDetailDTO> {
    const versions = await tx
      .selectFrom('rule_versions')
      .selectAll()
      .where('workspace_id', '=', ctx.workspaceId)
      .where('rule_id', '=', rule.id)
      .execute();
    const draft = versions.find((v) => v.status === 'draft');
    const latest = versions.filter((v) => v.status === 'published').sort((a, b) => (b.version_no ?? 0) - (a.version_no ?? 0))[0];
    const keys = new Set<string>();
    for (const v of [draft, latest]) {
      if (v) for (const c of collectRuleCalls(definitionOf(rule.kind as RuleKind, v as unknown as DraftContent))) keys.add(c.key);
    }
    const callees =
      keys.size === 0
        ? []
        : await tx.selectFrom('rules').select(['id', 'key', 'name', 'archived_at']).where('workspace_id', '=', ctx.workspaceId).where('key', 'in', [...keys]).orderBy('key').limit(100).execute();
    return {
      rule: (await this.#dtos(tx, ctx, [rule]))[0],
      callees: callees.map((c) => ({ ruleId: c.id, key: c.key, name: c.name, archived: c.archived_at !== null })),
      versions: versions
        .filter((v) => v.status !== 'draft')
        .sort((a, b) => (b.version_no ?? 0) - (a.version_no ?? 0))
        .map(toRuleVersionDTO),
      draft: draft ? toRuleVersionDTO(draft) : null,
    };
  }

  /** `RuleDTO`s for `rules`, from three set queries (version stubs, drafts, usage counts). */
  async #dtos(tx: Transaction<DB>, ctx: TenantContext, rules: RuleRow[]): Promise<RuleDTO[]> {
    if (rules.length === 0) return [];
    const ids = rules.map((r) => r.id);
    const stubs = (await tx
      .selectFrom('rule_versions')
      .select(['rule_id', 'version_no', 'status', 'effective_from', sql<number>`jsonb_array_length(tests)`.as('tests_count')])
      .where('workspace_id', '=', ctx.workspaceId)
      .where('rule_id', 'in', ids)
      .where('status', '<>', 'draft')
      .execute()) as unknown as VersionStub[];
    const drafts = await tx
      .selectFrom('rule_versions')
      .selectAll()
      .where('workspace_id', '=', ctx.workspaceId)
      .where('rule_id', 'in', ids)
      .where('status', '=', 'draft')
      .execute();
    const usages = await tx
      .selectFrom('rule_usages')
      .select(['rule_id', (eb) => eb.fn.countAll<string>().as('n')])
      .where('workspace_id', '=', ctx.workspaceId)
      .where('rule_id', 'in', ids)
      .groupBy('rule_id')
      .execute();
    const asOf = await this.today(tx, ctx.workspaceId);
    return rules.map((r): RuleDTO => {
      const mine = stubs.filter((s) => s.rule_id === r.id);
      const stamp = (s: VersionStub) => ({ versionNo: s.version_no, effectiveFrom: String(s.effective_from).slice(0, 10) });
      const inForce = mine
        .filter((s) => s.status === 'published' && String(s.effective_from).slice(0, 10) <= asOf)
        .sort((a, b) => String(b.effective_from).localeCompare(String(a.effective_from)) || b.version_no - a.version_no)[0];
      // the highest-numbered published version; a retired one never counts (it will never be in force)
      const latest = mine.filter((s) => s.status === 'published').reduce<VersionStub | undefined>((m, s) => (!m || s.version_no > m.version_no ? s : m), undefined);
      const draft = drafts.find((d) => d.rule_id === r.id);
      const kind = r.kind as RuleKind;
      return {
        id: r.id,
        workspaceId: r.workspace_id,
        key: r.key,
        name: r.name,
        kind,
        description: r.description,
        createdBy: r.created_by,
        createdAt: new Date(r.created_at).toISOString(),
        archivedAt: r.archived_at === null ? null : new Date(r.archived_at).toISOString(),
        inForce: inForce ? stamp(inForce) : null,
        latest: latest ? stamp(latest) : null,
        draft: draft
          ? {
              id: draft.id,
              editedBy: draft.edited_by,
              editedAt: new Date(draft.edited_at).toISOString(),
              problems: draftProblems(kind, {
                inputs: draft.inputs as DraftContent['inputs'],
                params: draft.params as DraftContent['params'],
                body: draft.body,
                output: draft.output as DraftContent['output'],
                tests: draft.tests as DraftContent['tests'],
              }).length,
            }
          : null,
        testsCount: draft ? (draft.tests as unknown[]).length : (latest?.tests_count ?? 0),
        usageCount: Number(usages.find((u) => u.rule_id === r.id)?.n ?? 0),
      };
    });
  }
}
