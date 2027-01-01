import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { isUuid, opsRowLink, opsRunLink, type ResolvedAccess, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../../db/schema.generated';
import { AccessService } from '../../../access/access.service';
import { TableCatalog } from '../../../tables/table-catalog';
import { registerEngineHandler } from '../../jobs/engine-job-runner';
import type { JobRow } from '../../jobs/engine-jobs.service';
import { NOTIFICATIONS, type NotificationPort } from '../notification.port';
import { failureOf, loadRunFacts, permanent } from './support';
import { selectRowById } from '../../row-sql';
import { isObject } from '../../../../common/is-object';
import { NotificationDeliveryService } from '../../../integrations/delivery/delivery.service';
import { NOTIFY_CHANNELS } from '../../validate';
import { EMAIL_RECIPIENT_CAP, sendEmails } from '../../../integrations/delivery/send-emails';
import { hiddenAnywhere, lockHiddenForRows } from '../../../rows/row-lock-hidden';
import { readNotifyRender, renderWithout, type NotifyRender } from '../notify-render';

// Track D Task 9: the `notify` emitter target. Single-phase (database only). The payload is Task 8's
// `{actionId, eventId, runId, rowRef, config, payload}` with `config.title`/`config.body` already rendered at commit.
//
// Recipients (`config.to`), always narrowed to ACTIVE members, and, when the run is bound to a row, to those who can read
// that row (their `view` action and `view` row scope on the table, as `AccessService.accessFor` resolves them for that
// member: a suspended member has none, a region-scoped member sees only her region's rows):
//   starter  the run's `started_by`         admins   base role owner or admin      members  every member
//   role     a role key (base or custom)     user     a user id                      column   a `member` column of the row
// A run without a row (standalone) has no read restriction beyond membership. Nobody left to notify is success.

// Column visibility, per recipient: the title and body are rendered once at commit over every column (the fast path). A recipient who may
// not read some column of the row (a column role, or a `hidden` state lock on the row's state, now or when the text was rendered; managers,
// owners and admins are exempt, as on reads) gets the text rendered AGAIN from the job's snapshot with those cells removed, so a lock or a
// role added after the notify was published is honoured at send time. Recipients are grouped by what they cannot read, one create per
// group. The same holds for email. A job with no usable snapshot gives such a recipient a text with no row values (fail closed, logged once).
//
/** `notifications.title` / `.body` limits (the templates can render arbitrarily long text from a row). */
const TITLE_MAX = 200;
const BODY_MAX = 2000;
const clamp = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}\u2026` : s);

const KINDS = new Set(['starter', 'admins', 'members', 'role', 'user', 'column']);

/** A member-column cell as user ids (a single id, or a list). */
function userIdsOf(cell: unknown): string[] {
  const list = Array.isArray(cell) ? cell : [cell];
  return list.filter((v): v is string => typeof v === 'string' && isUuid(v)).map((v) => v.toLowerCase());
}

@Injectable()
export class NotifyHandler implements OnModuleInit {
  readonly #logger = new Logger(NotifyHandler.name);

  constructor(
    private readonly catalog: TableCatalog,
    private readonly access: AccessService,
    @Inject(NOTIFICATIONS) private readonly notifications: NotificationPort,
    private readonly delivery: NotificationDeliveryService,
  ) {}

  onModuleInit(): void {
    registerEngineHandler('notify', { handle: (tx, job) => this.#notify(tx, job) });
  }

  async #notify(tx: Transaction<DB>, job: JobRow): Promise<Record<string, unknown>> {
    const ws = job.workspaceId;
    const p = job.payload as { config?: unknown; rowRef?: unknown; render?: unknown; payload?: unknown };
    const config = isObject(p.config) ? p.config : {};
    const to = isObject(config.to) ? config.to : {};
    const kind = typeof to.kind === 'string' ? to.kind : '';
    if (!KINDS.has(kind)) throw permanent(`invalid_config: notify config.to.kind must be one of ${[...KINDS].join(', ')}`);
    const value = typeof to.value === 'string' ? to.value.trim() : '';
    if ((kind === 'role' || kind === 'user' || kind === 'column') && value === '') throw permanent(`invalid_config: notify to '${kind}' needs config.to.value`);
    if (kind === 'user' && !isUuid(value)) throw permanent(`invalid_config: notify to 'user' needs a user id, got '${value}'`);
    const title = typeof config.title === 'string' ? clamp(config.title.trim(), TITLE_MAX) : '';
    if (title === '') throw permanent('invalid_config: notify has no config.title');
    const body = typeof config.body === 'string' && config.body !== '' ? clamp(config.body, BODY_MAX) : null;

    const channel = config.channel === undefined ? 'in_app' : config.channel;
    if (typeof channel !== 'string' || !NOTIFY_CHANNELS.has(channel)) throw permanent(`invalid_config: notify config.channel must be one of ${[...NOTIFY_CHANNELS].join(', ')}`);

    const ref = isObject(p.rowRef) && typeof p.rowRef.tableId === 'string' && typeof p.rowRef.rowId === 'string' ? { tableId: p.rowRef.tableId, rowId: p.rowRef.rowId } : null;
    try {
      const run = kind === 'starter' ? await loadRunFacts(tx, ws, job.runId) : null;
      let table: TableMeta | null = null;
      if (ref) table = await this.catalog.load(tx, ref.tableId, { workspaceId: ws });

      const candidates = await this.#candidates(tx, ws, kind, value, run?.startedBy ?? null, table, ref?.rowId ?? null);
      // `accessFor` borrows a worker connection per call, and a row-scope predicate can bind the member's own id, so the
      // resolution is per user (not per role set); each is computed once here and handed to the port, which reuses it.
      const render = readNotifyRender(p.render);
      // The row whose cells the text can carry: the run's row, or (an unbound row-triggered run) the trigger row `run.context` names. Its table decides what a recipient may read.
      const hideRef = ref ?? triggerRef(render, p.payload);
      let hideTable: TableMeta | null = table;
      if (hideRef && !hideTable) hideTable = await this.catalog.load(tx, hideRef.tableId, { workspaceId: ws }).catch(() => null);
      const hasRoot = render?.root != null;
      // the row as it is NOW (its state decides which cells a recipient may read now) and the state the text was rendered in; both asked once per job, for a recipient with no manage grant
      let lockedNow = new Set<string>();
      let lockedThen = new Set<string>();
      if (hideTable && hideRef) {
        const current = (await selectRowById<Record<string, unknown>>(hideTable, hideRef.rowId).execute(tx)).rows[0] ?? null;
        const committed = render?.root && isObject(render.root.row) ? statusRec(hideTable, render.root.row) : null;
        // a row that is gone, or a text with no snapshot to say which state it was rendered in, fails closed: every column some state hides
        lockedNow = current ? await lockedKeys(tx, hideTable, current) : await hiddenAnywhere(tx, hideTable);
        lockedThen = committed ? await lockedKeys(tx, hideTable, committed) : await hiddenAnywhere(tx, hideTable);
      }
      const groups = new Map<string, { hidden: Set<string>; userIds: string[]; access: Map<string, ResolvedAccess> }>();
      let failedClosed = false;
      for (const userId of candidates) {
        let hidden = new Set<string>();
        let resolved: ResolvedAccess | undefined;
        if (hideTable && hideRef) {
          resolved = await this.access.accessFor(ws, { userId }, hideTable.table.id);
          const canView = await this.access.rowMatches(tx, resolved, hideTable, hideRef.rowId, 'view');
          // RECIPIENT FILTER (a bound run): row-level `view`; no row access at all drops the recipient. An unbound run keeps every recipient but shows one who cannot view the trigger row none of its cells.
          if (!canView && ref) continue;
          hidden = canView ? this.#unreadable(hideTable, resolved, lockedNow, lockedThen) : new Set([...hideTable.columnsByKey.values()].filter((c) => !c.deletedAt).map((c) => c.key));
          if (!ref) resolved = undefined;
        }
        const key = [...hidden].sort().join('\u0000');
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { hidden, userIds: [], access: new Map() }));
        g.userIds.push(userId);
        if (resolved) g.access.set(userId, resolved);
        if (hidden.size > 0 && !hasRoot) failedClosed = true;
      }
      // one line per job, not per recipient: a recipient who cannot read some column got a text without row values
      if (failedClosed) this.#logger.warn(`notify job ${job.id}: no render snapshot (queued before per-recipient rendering, or too large); recipients who cannot read every column got a text without row values`);
      const userIds = [...groups.values()].flatMap((g) => g.userIds);
      if (userIds.length === 0) return { userIds: [], notified: 0 };

      let notified = 0;
      let emailBudget = EMAIL_RECIPIENT_CAP;
      let emailResult: Record<string, unknown> | null = null;
      for (const g of groups.values()) {
        // nothing is hidden from this group: the text rendered at commit is the one they get
        const text = g.hidden.size === 0 ? { title, body } : renderWithout(render, g.hidden);
        const gTitle = clamp(text.title.trim(), TITLE_MAX) || 'A workflow notification';
        const gBody = text.body !== null && text.body !== '' ? clamp(text.body, BODY_MAX) : null;
        if (channel === 'email') {
          // the cap is per job, not per group: what is left of it goes to this group, the rest is counted as capped
          const take = g.userIds.slice(0, emailBudget);
          const over = g.userIds.slice(take.length);
          emailBudget -= take.length;
          if (take.length > 0) {
            const r = await this.#email(tx, job, take, gTitle, gBody);
            emailResult = emailResult === null ? r : mergeEmail(emailResult, r);
          }
          if (over.length > 0) emailResult = mergeEmail(emailResult ?? { userIds: [], notified: 0 }, { capped: over.slice(0, 20), cappedCount: over.length });
          continue;
        }
        const ids = await this.notifications.create(tx, ws, {
          userIds: g.userIds,
          kind: 'notify',
          title: gTitle,
          body: gBody,
          link: ref ? opsRowLink(ws, ref.tableId, ref.rowId) : job.runId ? opsRunLink(ws, job.runId) : `/${ws}`,
          ...(ref ? { tableId: ref.tableId, rowId: ref.rowId } : {}),
          ...(job.runId ? { runId: job.runId } : {}),
          ...(g.access.size > 0 ? { access: g.access } : {}),
        });
        notified += ids.length;
      }
      return channel === 'email' ? (emailResult ?? { userIds: [], notified: 0 }) : { userIds, notified };
    } catch (err) {
      throw failureOf(err);
    }
  }

  /**
   * The columns the recipient may not read on this row: hidden by their column role (this applies to a manager who is not the owner too, as on reads), plus the ones a `hidden`
   * state lock hides in the row's state now or when the text was rendered (a manager is exempt from locks, as on reads).
   */
  #unreadable(table: TableMeta, access: ResolvedAccess, lockedNow: ReadonlySet<string>, lockedThen: ReadonlySet<string>): Set<string> {
    const out = new Set<string>();
    for (const c of table.columnsByKey.values()) if (!c.deletedAt && (access.columns[c.key] === undefined || access.columns[c.key] === 'hidden')) out.add(c.key);
    if (!access.canManage) {
      for (const k of lockedNow) out.add(k);
      for (const k of lockedThen) out.add(k);
    }
    return out;
  }

  /** `channel: 'email'`: see `sendEmails`. No in-app notification is written; the key is per job and recipient. */
  #email(tx: Transaction<DB>, job: JobRow, userIds: string[], title: string, body: string | null): Promise<Record<string, unknown>> {
    return sendEmails(tx, this.delivery, job.workspaceId, job.id, userIds, title, body);
  }

  /** Active members the recipient rule names, in a stable order. */
  async #candidates(tx: Transaction<DB>, ws: string, kind: string, value: string, startedBy: string | null, table: TableMeta | null, rowId: string | null): Promise<string[]> {
    const active = sql`m.workspace_id = ${ws}::uuid and m.status = 'active'`;
    let rule;
    switch (kind) {
      case 'starter':
        if (startedBy === null) return [];
        rule = sql`m.user_id = ${startedBy}::uuid`;
        break;
      case 'admins':
        rule = sql`m.role in ('owner', 'admin')`;
        break;
      case 'members':
        rule = sql`true`;
        break;
      case 'role':
        rule = sql`(m.role = ${value} or ${value} = any(m.role_keys))`;
        break;
      case 'user':
        rule = sql`m.user_id = ${value}::uuid`;
        break;
      default: {
        // column: a member column of the row
        const col = table?.columnsByKey.get(value);
        if (!table || rowId === null) throw permanent(`invalid_config: notify to 'column' needs a run bound to a row`);
        if (!col || col.type !== 'member') throw permanent(`invalid_config: '${value}' is not a member column of the run's table`);
        const cell = (await selectRowById<{ v: unknown }>(table, rowId, { columns: sql`${sql.id(col.physicalName)} as v`, live: true }).execute(tx)).rows[0]?.v;
        const ids = userIdsOf(cell);
        if (ids.length === 0) return [];
        rule = sql`m.user_id = any(${ids}::uuid[])`;
      }
    }
    const r = await sql<{ user_id: string }>`select m.user_id from public.workspace_members m where ${active} and ${rule} order by m.user_id`.execute(tx);
    return r.rows.map((x) => x.user_id);
  }
}

/** A record carrying only the status cells of a snapshot row, keyed by physical name (what `rowStatuses` reads). */
function statusRec(table: TableMeta, row: Record<string, unknown>): Record<string, unknown> {
  const statusIds = new Set(table.table.workflows.map((w) => w.statusColumnId));
  const rec: Record<string, unknown> = {};
  for (const c of table.columnsByKey.values()) if (statusIds.has(c.id) && c.key in row) rec[c.physicalName] = row[c.key];
  return rec;
}

/** Two email results of one job (one per group of recipients). */
function mergeEmail(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
  return {
    ...a,
    userIds: [...arr(a.userIds), ...arr(b.userIds)],
    notified: num(a.notified) + num(b.notified),
    skipped: [...arr(a.skipped), ...arr(b.skipped)],
    capped: [...arr(a.capped), ...arr(b.capped)].slice(0, 20),
    cappedCount: num(a.cappedCount) + num(b.cappedCount),
  };
}

/** The columns a `hidden` state lock hides for a user without manage, in the state of `rec` (the notified person is a user, not an API key). */
async function lockedKeys(tx: Transaction<DB>, table: TableMeta, rec: Record<string, unknown>): Promise<Set<string>> {
  return (await lockHiddenForRows(tx, table, { canManage: false }, { kind: 'user' }, [{ ...rec, id: 'r' }])).get('r') ?? new Set<string>();
}

/** The row an unbound row-triggered run carries: `run.context.tableId` / `rowId` of the snapshot, else those of the job's default payload. */
function triggerRef(render: NotifyRender | null, payload: unknown): { tableId: string; rowId: string } | null {
  const run = render?.root && isObject(render.root.run) ? render.root.run : null;
  for (const c of [run && isObject(run.context) ? run.context : null, isObject(payload) ? payload : null]) {
    if (c && typeof c.tableId === 'string' && typeof c.rowId === 'string' && isUuid(c.tableId) && isUuid(c.rowId)) return { tableId: c.tableId.toLowerCase(), rowId: c.rowId.toLowerCase() };
  }
  return null;
}
