import type { RuleCreateRequest, RuleDraftSaveRequest } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import type { ApplyEnv, KindApplier } from '../kind-applier';
import { writeAuditEntry } from '../../../workspace/audit.service';
import { asApp } from './util';

const unmet = (reason: string): PlatformError => new PlatformError('conflict', 'The workspace does not hold what this rule change needs', { reason });

/**
 * A failing rule test carries its whole report (inputs, expected and actual values) for the editor: nothing of that leaves an apply. The error keeps its
 * code and message, and its details shrink to counts and the names of the tests that failed.
 */
function strip(err: unknown): unknown {
  if (!(err instanceof PlatformError) || err.code !== 'tests_failed') return err;
  const d = (err.details ?? {}) as { report?: { passed?: number; failed?: number; results?: { name?: unknown; ok?: unknown }[] }; noTests?: unknown };
  const failed = (d.report?.results ?? []).filter((r) => r.ok === false && typeof r.name === 'string').map((r) => (r.name as string).slice(0, 80)).slice(0, 100);
  return new PlatformError('tests_failed', err.message, { reason: 'rule_tests_failed', noTests: d.noTests === true, passed: d.report?.passed ?? 0, failed: d.report?.failed ?? 0, tests: failed });
}

/**
 * A new version of a rule is checked against the callers that follow it, as they are published NOW. A caller the package changes in the same apply (a
 * form, a rule or a workflow that calls it) is published after the rule, so the check sees its old version and refuses a rule change its new version needs.
 * That failure is reported by its own code (nothing is written), naming the objects: change the rule first, in an apply of its own, then the callers.
 * The callers of the failure are mapped to the keys of the objects they belong to; one the package does not change keeps the engine's own error.
 */
async function sameApplyCallers(err: unknown, key: string, env: ApplyEnv): Promise<PlatformError | undefined> {
  if (!(err instanceof PlatformError) || err.code !== 'rule_callers_break') return undefined;
  const callers = ((err.details as { callers?: { kind?: string; id?: string }[] } | undefined)?.callers ?? []).filter((c) => typeof c.id === 'string' && /^[0-9a-f-]{36}$/i.test(c.id));
  const ws = env.ctx.workspaceId;
  const owners = new Set<string>();
  await asApp(env, async () => {
    for (const c of callers) {
      const q =
        c.kind === 'form_version'
          ? sql<{ k: string }>`select 'form:' || f.key k from public.form_versions v join public.forms f on f.id = v.form_id and f.workspace_id = v.workspace_id where v.workspace_id = ${ws}::uuid and v.id = ${c.id}::uuid`
          : c.kind === 'workflow_version'
            ? sql<{ k: string }>`select 'workflow:' || w.key k from public.workflow_versions v join public.workflows w on w.id = v.workflow_id and w.workspace_id = v.workspace_id where v.workspace_id = ${ws}::uuid and v.id = ${c.id}::uuid`
            : c.kind === 'rule'
              ? sql<{ k: string }>`select 'rule:' || r.key k from public.rules r where r.workspace_id = ${ws}::uuid and r.id = ${c.id}::uuid`
              : null;
      const k = q ? (await q.execute(env.tx)).rows[0]?.k : undefined;
      if (k !== undefined && env.edited.has(k)) owners.add(k);
    }
  });
  if (owners.size === 0) return undefined;
  return new PlatformError('invalid_definition', 'A rule and a caller of it cannot change in the same apply', { reason: 'rule_caller_change_same_apply', objects: [`rule:${key}`, ...[...owners].sort()].sort() });
}

/**
 * Rules by key. A new rule is created, its content saved into the draft and published; a changed rule gets the new content as a new version.
 * Rules need two people to publish (the publisher must differ from every editor of the draft), and that holds here with no exemption: the draft
 * is saved as the caller and published as the approver of the apply (a second person, so a different one). The effective date is the file's, else today in the workspace's zone. A removed rule is archived (refused while a caller still uses
 * it). The kind of a rule cannot change, and a draft somebody else holds is never overwritten.
 */
export const ruleApplier: KindApplier = {
  kind: 'rule',
  unsupported(c, { current, desired }) {
    if (c.op === 'remove') return undefined;
    if (c.op === 'rename') return 'rule_rename';
    const cur = current.rules[c.key];
    if (c.op === 'change' && cur && desired.rules[c.key] && cur.rule.kind !== desired.rules[c.key]!.rule.kind) return 'rule_kind_change';
    return undefined;
  },
  async apply(change, env) {
    const { st, svc, tx, ctx } = env;
    const key = change.key;
    if (change.op === 'remove') {
      const id = st.ids.rules.get(key);
      if (!id) throw unmet('rule_unknown');
      await asApp(env, () => svc.rules.archiveInTx(tx, ctx, id));
      st.ids.rules.delete(key);
      return;
    }
    const b = st.desired.rules[key];
    if (!b) return;
    const r = b.rule;
    await asApp(env, async () => {
      let id = st.ids.rules.get(key);
      if (!id) {
        const created = await svc.rules.createInTx(tx, ctx, { key, name: r.name, kind: r.kind, ...(r.description ? { description: r.description } : {}) } as RuleCreateRequest);
        id = created.rule.id;
        st.ids.rules.set(key, id);
      } else {
        const held = await sql<{ id: string }>`select id from public.rule_versions where workspace_id = ${ctx.workspaceId}::uuid and rule_id = ${id}::uuid and status = 'draft'`.execute(tx);
        if (held.rows.length > 0) throw new PlatformError('conflict', 'This rule has a draft somebody is working on', { reason: 'draft_exists' });
      }
      await svc.rules.saveDraftInTx(tx, ctx, id, { name: r.name, description: r.description ?? null, inputs: r.inputs, params: r.params, body: r.body, output: r.output, tests: b.tests.tests } as RuleDraftSaveRequest);
      const effectiveFrom = r.effectiveFrom ?? (await svc.rules.today(tx, ctx.workspaceId));
      // the approver publishes; a key's apply keeps the key id on the actor, so the publish audits it
      const publisher = { ...ctx, actor: { kind: 'user' as const, userId: env.approver, roles: [], attributes: {}, ...(ctx.actor.apiKeyId ? { apiKeyId: ctx.actor.apiKeyId } : {}) } };
      const published = await svc.rules.publishInTx(tx, publisher, id, { effectiveFrom }).catch(async (err: unknown) => {
        throw (await sameApplyCallers(err, key, env)) ?? strip(err);
      });
      st.pins.rules.set(key, published.id);
      // the publish audits its publisher (the approver); this entry names how it came about: through a config apply, by which key and calling admin
      await writeAuditEntry(tx, { ...ctx, actor: { ...ctx.actor, userId: env.approver } }, { action: 'config.rule.published', targetType: 'rule', targetId: id, data: { via: 'config_apply', ruleVersionId: published.id, ...env.via } });
    });
  },
};
