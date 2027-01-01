import { Injectable } from '@nestjs/common';
import type { RuleUsageDTO } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';

export type ConsumerKind = RuleUsageDTO['consumerKind'];
/** Can the viewer see this table (and this column of it, when given)? Used by `list` to hide what they cannot see. */
export type UsageViewer = (tableId: string, columnKey: string | null) => Promise<boolean>;
export interface UsageRef {
  ruleKey: string;
  path: string;
  /** The pinned version, or null when the consumer follows the version in force. */
  pin: number | null;
}

/** A consumer may use this many (path, rule) pairs; more is a 422 `limit`, never a huge insert. */
export const MAX_USAGES_PER_CONSUMER = 500;

/** One ref per (path, rule); the first wins. */
export function dedupeRefs(refs: readonly UsageRef[]): UsageRef[] {
  const seen = new Set<string>();
  const out: UsageRef[] = [];
  for (const r of refs) {
    const id = `${r.path}\u0000${r.ruleKey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(r);
  }
  return out;
}

/**
 * Who uses which rule (`rule_usages`, spec §6.1). Exported for every consumer: a consumer replaces all its rows in its
 * own transaction, in the same statement sequence as its save. Every query is `workspace_id`-scoped on top of the wall.
 */
@Injectable()
export class RuleUsages {
  /**
   * Deletes the consumer's rows and inserts `refs`. A key that is not a rule of this workspace is 422
   * `invalid_definition` `{path, key}`; so is a new use of an archived rule (rows the consumer already had are kept, so a
   * consumer stored before an archive keeps working); more than `MAX_USAGES_PER_CONSUMER` pairs is 422 `limit`.
   */
  async replaceFor(tx: Transaction<DB>, workspaceId: string, consumer: { kind: ConsumerKind; id: string }, refs: readonly UsageRef[]): Promise<void> {
    const wanted = dedupeRefs(refs);
    if (wanted.length > MAX_USAGES_PER_CONSUMER) {
      throw new PlatformError('invalid_definition', `A consumer can use at most ${MAX_USAGES_PER_CONSUMER} rule calls`, { limit: MAX_USAGES_PER_CONSUMER, count: wanted.length });
    }
    const keys = [...new Set(wanted.map((r) => r.ruleKey))];
    const rules = keys.length === 0 ? [] : await tx.selectFrom('rules').select(['id', 'key', 'archived_at']).where('workspace_id', '=', workspaceId).where('key', 'in', keys).execute();
    const byKey = new Map(rules.map((r) => [r.key, r]));
    const before = await tx
      .selectFrom('rule_usages')
      .select('rule_id')
      .where('workspace_id', '=', workspaceId)
      .where('consumer_kind', '=', consumer.kind)
      .where('consumer_id', '=', consumer.id)
      .execute();
    const had = new Set(before.map((r) => r.rule_id));
    for (const r of wanted) {
      const rule = byKey.get(r.ruleKey);
      if (!rule) throw new PlatformError('invalid_definition', `Rule "${r.ruleKey}" is unknown`, { path: r.path, key: r.ruleKey });
      if (rule.archived_at !== null && !had.has(rule.id)) {
        throw new PlatformError('invalid_definition', `Rule "${r.ruleKey}" is archived`, { path: r.path, key: r.ruleKey, reason: 'archived' });
      }
    }
    await tx
      .deleteFrom('rule_usages')
      .where('workspace_id', '=', workspaceId)
      .where('consumer_kind', '=', consumer.kind)
      .where('consumer_id', '=', consumer.id)
      .execute();
    for (let i = 0; i < wanted.length; i += 200) {
      await tx
        .insertInto('rule_usages')
        .values(
          wanted.slice(i, i + 200).map((r) => ({
            workspace_id: workspaceId,
            rule_id: byKey.get(r.ruleKey)!.id,
            consumer_kind: consumer.kind,
            consumer_id: consumer.id,
            consumer_path: r.path,
            follows: r.pin === null,
            pinned_version_no: r.pin,
          })),
        )
        .execute();
    }
  }

  /** The rows that use `ruleId`, newest consumers last by kind, id and path, with a label from each consumer. */
  async list(tx: Transaction<DB>, workspaceId: string, ruleId: string, mayView?: UsageViewer): Promise<RuleUsageDTO[]> {
    const rows = await tx
      .selectFrom('rule_usages')
      .select(['consumer_kind', 'consumer_id', 'consumer_path', 'follows', 'pinned_version_no'])
      .where('workspace_id', '=', workspaceId)
      .where('rule_id', '=', ruleId)
      .orderBy('consumer_kind')
      .orderBy('consumer_id')
      .orderBy('consumer_path')
      .limit(MAX_USAGES_PER_CONSUMER * 10)
      .execute();
    const labels = await this.#labels(tx, workspaceId, rows);
    const owners = await this.#owners(tx, workspaceId, rows);
    const out: RuleUsageDTO[] = [];
    for (const r of rows) {
      const k = `${r.consumer_kind}|${r.consumer_id}`;
      const owner = owners.get(k);
      const base = { consumerKind: r.consumer_kind as ConsumerKind, consumerId: r.consumer_id, consumerPath: r.consumer_path, follows: r.follows, pinnedVersionNo: r.pinned_version_no };
      // A table or column the viewer cannot see: the entry stays (so the usage count is honest), but it names nothing.
      if (mayView && owner?.tableId !== undefined && !(await mayView(owner.tableId, owner.columnKey ?? null))) {
        out.push({ ...base, consumerPath: '', label: null, hidden: true });
        continue;
      }
      out.push({ ...base, label: labels.get(k) ?? r.consumer_id, ...(owner ? { owner } : {}) });
    }
    return out;
  }

  /**
   * The ids a console links with, by `kind|id`, each looked up with `workspace_id = ws`: a consumer that is not one of this
   * workspace's entities has no entry, so no id of another workspace's table, form or workflow is ever returned.
   */
  async #owners(tx: Transaction<DB>, ws: string, rows: { consumer_kind: string; consumer_id: string }[]): Promise<Map<string, NonNullable<RuleUsageDTO['owner']>>> {
    const out = new Map<string, NonNullable<RuleUsageDTO['owner']>>();
    const ids = (kind: ConsumerKind) => [...new Set(rows.filter((r) => r.consumer_kind === kind).map((r) => r.consumer_id))];
    const col = ids('column');
    if (col.length > 0) {
      for (const r of await tx.selectFrom('data_columns').select(['id', 'table_id', 'key']).where('workspace_id', '=', ws).where('id', 'in', col).execute()) {
        out.set(`column|${r.id}`, { tableId: r.table_id, columnKey: r.key });
      }
    }
    const sync = ids('sync');
    if (sync.length > 0) {
      for (const r of await tx.selectFrom('inflow_syncs').select(['id', 'table_id']).where('workspace_id', '=', ws).where('id', 'in', sync).execute()) {
        out.set(`sync|${r.id}`, { syncId: r.id, tableId: r.table_id });
      }
    }
    const wf = ids('workflow_version');
    if (wf.length > 0) {
      for (const r of await tx.selectFrom('workflow_versions').select(['id', 'workflow_id']).where('workspace_id', '=', ws).where('id', 'in', wf).execute()) {
        out.set(`workflow_version|${r.id}`, { workflowId: r.workflow_id });
      }
    }
    const fm = ids('form_version');
    if (fm.length > 0) {
      for (const r of await tx.selectFrom('form_versions').select(['id', 'form_id']).where('workspace_id', '=', ws).where('id', 'in', fm).execute()) {
        out.set(`form_version|${r.id}`, { formId: r.form_id });
      }
    }
    const rl = ids('rule');
    if (rl.length > 0) {
      for (const r of await tx.selectFrom('rules').select(['id', 'key']).where('workspace_id', '=', ws).where('id', 'in', rl).execute()) {
        out.set(`rule|${r.id}`, { ruleId: r.id, ruleKey: r.key });
      }
    }
    return out;
  }

  /** Labels by `kind|id`: a column's label, a sync's name, a workflow's name and version, a form's name and version, a rule's name. */
  async #labels(tx: Transaction<DB>, ws: string, rows: { consumer_kind: string; consumer_id: string }[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const ids = (kind: ConsumerKind) => [...new Set(rows.filter((r) => r.consumer_kind === kind).map((r) => r.consumer_id))];
    const put = (kind: ConsumerKind, id: string, label: string) => out.set(`${kind}|${id}`, label);
    const col = ids('column');
    if (col.length > 0) {
      for (const r of await tx.selectFrom('data_columns').select(['id', 'label']).where('workspace_id', '=', ws).where('id', 'in', col).execute()) put('column', r.id, r.label);
    }
    const sync = ids('sync');
    if (sync.length > 0) {
      for (const r of await tx.selectFrom('inflow_syncs').select(['id', 'name']).where('workspace_id', '=', ws).where('id', 'in', sync).execute()) put('sync', r.id, r.name);
    }
    const wf = ids('workflow_version');
    if (wf.length > 0) {
      const found = await tx
        .selectFrom('workflow_versions as v')
        .innerJoin('workflows as w', (j) => j.onRef('w.workspace_id', '=', 'v.workspace_id').onRef('w.id', '=', 'v.workflow_id'))
        .select(['v.id', 'v.version', 'w.name'])
        .where('v.workspace_id', '=', ws)
        .where('v.id', 'in', wf)
        .execute();
      for (const r of found) put('workflow_version', r.id, `${r.name} v${r.version}`);
    }
    const fm = ids('form_version');
    if (fm.length > 0) {
      const found = await tx
        .selectFrom('form_versions as v')
        .innerJoin('forms as f', (j) => j.onRef('f.workspace_id', '=', 'v.workspace_id').onRef('f.id', '=', 'v.form_id'))
        .select(['v.id', 'v.version', 'f.name'])
        .where('v.workspace_id', '=', ws)
        .where('v.id', 'in', fm)
        .execute();
      for (const r of found) put('form_version', r.id, `${r.name} v${r.version}`);
    }
    const rl = ids('rule');
    if (rl.length > 0) {
      for (const r of await tx.selectFrom('rules').select(['id', 'name']).where('workspace_id', '=', ws).where('id', 'in', rl).execute()) put('rule', r.id, r.name);
    }
    return out;
  }
}
