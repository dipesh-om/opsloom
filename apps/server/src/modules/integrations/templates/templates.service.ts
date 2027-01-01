import { Injectable } from '@nestjs/common';
import type {
  NotificationTemplate,
  NotificationTemplateCreate,
  NotificationTemplateDetail,
  TemplateChannel,
  TemplateDraftInput,
  TemplateRenderRequest,
  TemplateRenderResult,
  TemplateVersion,
} from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { assertPermission, hasPermission } from '../../tables/permission';
import { AuditService } from '../../workspace/audit.service';
import { BODY_MAX } from '../channels/sender.types';
import { extractVariables, renderTemplate } from './template-render';

type Tx = Transaction<DB>;
const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');
const iso = (d: Date | string): string => new Date(d).toISOString();
export interface TemplateRef {
  key: string;
  channel: TemplateChannel;
  locale?: string;
}
const DEFAULT_LOCALE = 'en';
/** Locales are stored lowercase (`en-us`), so `en-US` and `en-us` are one template. */
const normLocale = (l: string | undefined): string => (l ?? DEFAULT_LOCALE).toLowerCase();

interface VersionRow {
  id: string;
  template_id: string;
  version_no: number;
  status: string;
  subject: string | null;
  body: string;
  variables: string[];
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  published_at: Date | string | null;
  published_by: string | null;
}

const toVersion = (r: VersionRow): TemplateVersion => ({
  id: r.id,
  versionNo: r.version_no,
  status: r.status as TemplateVersion['status'],
  subject: r.subject,
  body: r.body,
  variables: r.variables,
  note: r.note,
  createdBy: r.created_by,
  createdAt: iso(r.created_at),
  publishedAt: r.published_at === null ? null : iso(r.published_at),
  publishedBy: r.published_by,
});

const toSummary = (r: {
  id: string;
  key: string;
  channel: string;
  locale: string;
  name: string;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  published_no: number | null;
  draft_no: number | null;
}): NotificationTemplate => ({
    id: r.id,
    key: r.key,
    channel: r.channel as TemplateChannel,
    locale: r.locale,
    name: r.name,
    publishedVersionNo: r.published_no,
    draftVersionNo: r.draft_no,
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  });

/** `422` when the content cannot be a template of this channel: bad placeholders, or an email without a subject. */
function checkContent(channel: TemplateChannel, c: { subject?: string | null; body: string }): string[] {
  const bad = (path: string, message: string): PlatformError => new PlatformError('validation_failed', message, { issues: [{ path: [path], message }] });
  if (channel === 'email' && (c.subject ?? '').trim() === '') throw bad('subject', 'an email template needs a subject');
  if (channel !== 'email' && c.subject != null) throw bad('subject', `a ${channel} template has no subject`);
  if (c.body.length > BODY_MAX[channel]) throw bad('body', `a ${channel} body is at most ${BODY_MAX[channel]} characters`);
  return extractVariables(c.subject, c.body);
}

/**
 * CE-I1: the versioned notification template store. A template (key + channel + locale) has numbered versions:
 * one editable draft, at most one published version, and retired history; a version that has left draft is frozen by
 * a database trigger. `manage_integrations` for every write (and for rendering anything but the published version);
 * reads need workspace membership.
 */
@Injectable()
export class NotificationTemplatesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  #summary(tx: Tx, ws: string) {
    return tx
      .selectFrom('notification_templates as t')
      .select((eb) => [
        't.id',
        't.key',
        't.channel',
        't.locale',
        't.name',
        't.created_by',
        't.created_at',
        't.updated_at',
        eb
          .selectFrom('notification_template_versions as v')
          .select('v.version_no')
          .whereRef('v.template_id', '=', 't.id')
          .whereRef('v.workspace_id', '=', 't.workspace_id')
          .where('v.status', '=', 'published')
          .as('published_no'),
        eb
          .selectFrom('notification_template_versions as v')
          .select('v.version_no')
          .whereRef('v.template_id', '=', 't.id')
          .whereRef('v.workspace_id', '=', 't.workspace_id')
          .where('v.status', '=', 'draft')
          .as('draft_no'),
      ])
      .where('t.workspace_id', '=', ws);
  }

  /** Locks the template row for the length of the transaction, so concurrent draft saves and publishes serialize. */
  async #lock(tx: Tx, ws: string, id: string): Promise<{ id: string; key: string; channel: TemplateChannel; locale: string }> {
    const row = await tx
      .selectFrom('notification_templates')
      .select(['id', 'key', 'channel', 'locale'])
      .where('workspace_id', '=', ws)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound();
    return { ...row, channel: row.channel as TemplateChannel };
  }

  list(ctx: TenantContext): Promise<NotificationTemplate[]> {
    return this.db.withTenant(ctx, async (tx) => (await this.#summary(tx, ctx.workspaceId).orderBy('t.key').orderBy('t.channel').orderBy('t.locale').execute()).map(toSummary));
  }

  get(ctx: TenantContext, id: string): Promise<NotificationTemplateDetail> {
    return this.db.withTenant(ctx, (tx) => this.#detail(tx, ctx, id));
  }

  async #detail(tx: Tx, ctx: TenantContext, id: string): Promise<NotificationTemplateDetail> {
    const ws = ctx.workspaceId;
    const t = await this.#summary(tx, ws).where('t.id', '=', id).executeTakeFirst();
    if (!t) throw notFound();
    // unpublished wording (draft, retired) is for those who manage integrations; everyone else sees the published version only
    const manager = await hasPermission(tx, ws, 'manage_integrations');
    let q = tx.selectFrom('notification_template_versions').selectAll().where('workspace_id', '=', ws).where('template_id', '=', id);
    if (!manager) q = q.where('status', '=', 'published');
    const versions = await q.orderBy('version_no', 'desc').execute();
    return { ...toSummary(t), draftVersionNo: manager ? t.draft_no : null, versions: versions.map(toVersion) };
  }

  /** The template and its first draft (version 1). A taken (key, channel, locale) → 409 `duplicate_key`. */
  create(ctx: TenantContext, req: NotificationTemplateCreate): Promise<NotificationTemplateDetail> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const variables = checkContent(req.channel, req);
      const t = await tx
        .insertInto('notification_templates')
        .values({ workspace_id: ctx.workspaceId, key: req.key, channel: req.channel, locale: normLocale(req.locale), name: req.name, created_by: ctx.actor.userId })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.#insertDraft(tx, ctx, t.id, 1, req, variables);
      await this.audit.write(tx, ctx, { action: 'notification_template.created', targetType: 'notification_template', targetId: t.id, data: { key: req.key, channel: req.channel, locale: normLocale(req.locale) } });
      return this.#detail(tx, ctx, t.id);
    });
  }

  #insertDraft(tx: Tx, ctx: TenantContext, templateId: string, versionNo: number, c: TemplateDraftInput, variables: string[]): Promise<unknown> {
    return tx
      .insertInto('notification_template_versions')
      .values({ workspace_id: ctx.workspaceId, template_id: templateId, version_no: versionNo, subject: c.subject ?? null, body: c.body, variables, note: c.note ?? null, created_by: ctx.actor.userId })
      .execute();
  }

  /** Replaces the single draft (creating it as the next version number when there is none); published versions are never touched. */
  saveDraft(ctx: TenantContext, id: string, req: TemplateDraftInput): Promise<NotificationTemplateDetail> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const t = await this.#lock(tx, ctx.workspaceId, id);
      const variables = checkContent(t.channel, req);
      const draft = await tx.selectFrom('notification_template_versions').select(['id', 'version_no']).where('workspace_id', '=', ctx.workspaceId).where('template_id', '=', id).where('status', '=', 'draft').executeTakeFirst();
      let versionNo: number;
      if (draft) {
        versionNo = draft.version_no;
        await tx.updateTable('notification_template_versions').set({ subject: req.subject ?? null, body: req.body, variables, note: req.note ?? null }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', draft.id).execute();
      } else {
        const max = await tx.selectFrom('notification_template_versions').select((eb) => eb.fn.max('version_no').as('n')).where('workspace_id', '=', ctx.workspaceId).where('template_id', '=', id).executeTakeFirst();
        versionNo = (max?.n ?? 0) + 1;
        await this.#insertDraft(tx, ctx, id, versionNo, req, variables);
      }
      await tx.updateTable('notification_templates').set({ updated_at: new Date() }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      await this.audit.write(tx, ctx, { action: 'notification_template.draft_saved', targetType: 'notification_template', targetId: id, data: { key: t.key, channel: t.channel, locale: t.locale, versionNo } });
      return this.#detail(tx, ctx, id);
    });
  }

  /** The draft becomes the published version and the previous published version is retired. No draft → 409 `conflict`. */
  publish(ctx: TenantContext, id: string): Promise<NotificationTemplateDetail> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const t = await this.#lock(tx, ctx.workspaceId, id);
      const draft = await tx.selectFrom('notification_template_versions').select(['id', 'version_no']).where('workspace_id', '=', ctx.workspaceId).where('template_id', '=', id).where('status', '=', 'draft').executeTakeFirst();
      if (!draft) throw new PlatformError('conflict', 'There is no draft to publish');
      const retired = await tx.updateTable('notification_template_versions').set({ status: 'retired' }).where('workspace_id', '=', ctx.workspaceId).where('template_id', '=', id).where('status', '=', 'published').returning('version_no').executeTakeFirst();
      await tx.updateTable('notification_template_versions').set({ status: 'published', published_at: new Date(), published_by: ctx.actor.userId }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', draft.id).execute();
      await tx.updateTable('notification_templates').set({ updated_at: new Date() }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      await this.audit.write(tx, ctx, {
        action: 'notification_template.published',
        targetType: 'notification_template',
        targetId: id,
        data: { key: t.key, channel: t.channel, locale: t.locale, versionNo: draft.version_no, retiredVersionNo: retired?.version_no ?? null },
      });
      return this.#detail(tx, ctx, id);
    });
  }

  /** Only a template that was never published (a draft-only one) can be deleted: 409 `conflict` after that. */
  delete(ctx: TenantContext, id: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const t = await this.#lock(tx, ctx.workspaceId, id);
      // a message that went out is reproducible from its recorded version number only while that version exists
      const sent = await tx.selectFrom('notification_template_versions').select('id').where('workspace_id', '=', ctx.workspaceId).where('template_id', '=', id).where('status', '<>', 'draft').limit(1).executeTakeFirst();
      if (sent) throw new PlatformError('conflict', 'A template with a published version cannot be deleted');
      await tx.deleteFrom('notification_templates').where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      await this.audit.write(tx, ctx, { action: 'notification_template.deleted', targetType: 'notification_template', targetId: id, data: { key: t.key, channel: t.channel, locale: t.locale } });
    });
  }

  /**
   * `POST …/render`: the published version, or `versionNo` (a draft or retired version needs `manage_integrations`, so
   * a member cannot read unpublished wording). Nothing is audited or stored.
   */
  render(ctx: TenantContext, id: string, req: TemplateRenderRequest): Promise<TemplateRenderResult> {
    return this.db.withTenant(ctx, async (tx) => {
      const t = await tx.selectFrom('notification_templates').select(['id', 'channel']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirst();
      if (!t) throw notFound();
      const q = tx.selectFrom('notification_template_versions').selectAll().where('workspace_id', '=', ctx.workspaceId).where('template_id', '=', id);
      const v = await (req.versionNo === undefined ? q.where('status', '=', 'published') : q.where('version_no', '=', req.versionNo)).executeTakeFirst();
      if (!v) throw req.versionNo === undefined ? new PlatformError('conflict', 'This template has no published version') : notFound();
      if (v.status !== 'published' && !(await hasPermission(tx, ctx.workspaceId, 'manage_integrations'))) throw notFound();
      return { templateId: id, versionNo: v.version_no, ...renderTemplate({ channel: t.channel as TemplateChannel, subject: v.subject, body: v.body, variables: v.variables }, req.variables ?? {}) };
    });
  }

  /**
   * For the notification emitter: the published version of (key, channel, locale), falling back to `en`, rendered with
   * `variables`. No such published template → 404; a missing variable → 422, so a bad send fails loudly.
   */
  renderByKey(ctx: TenantContext, ref: TemplateRef, variables: Record<string, string | number | boolean>): Promise<TemplateRenderResult> {
    return this.db.withTenant(ctx, (tx) => this.renderByKeyIn(tx, ctx.workspaceId, ref, variables));
  }

  /** `renderByKey` inside the caller's transaction (the delivery outbox renders in the transaction that queues the message). */
  async renderByKeyIn(tx: Tx, ws: string, ref: TemplateRef, variables: Record<string, string | number | boolean>): Promise<TemplateRenderResult & { locale: string }> {
    const want = normLocale(ref.locale);
    const locales = want !== DEFAULT_LOCALE ? [want, DEFAULT_LOCALE] : [DEFAULT_LOCALE];
    for (const locale of locales) {
      const v = await tx
        .selectFrom('notification_templates as t')
        .innerJoin('notification_template_versions as v', (j) => j.onRef('v.workspace_id', '=', 't.workspace_id').onRef('v.template_id', '=', 't.id'))
        .select(['t.id as template_id', 'v.version_no', 'v.subject', 'v.body', 'v.variables'])
        .where('t.workspace_id', '=', ws)
        .where('t.key', '=', ref.key)
        .where('t.channel', '=', ref.channel)
        .where('t.locale', '=', locale)
        .where('v.status', '=', 'published')
        .executeTakeFirst();
      if (v) return { templateId: v.template_id, versionNo: v.version_no, locale, ...renderTemplate({ channel: ref.channel, subject: v.subject, body: v.body, variables: v.variables }, variables) };
    }
    throw notFound();
  }
}
