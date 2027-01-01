import { Injectable, Logger } from '@nestjs/common';
import { WorkspaceSettingsSchema } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { clearMigrationOverdue, type MoveResult, type MoveSpec, type RunMoveHook, type RunRow } from '../pipeline/run-move';
import { addBusinessMinutes, DEFAULT_BUSINESS_CALENDAR, type BusinessCalendar } from './business-hours';

/** What one transaction that schedules many runs has already read (the transaction's clock, a state's timers, the calendar). */
export interface ScheduleCache {
  timers: Map<string, { id: string; after_minutes: number; business_hours: boolean }[]>;
  now: Date | null;
  calendar?: { cal: BusinessCalendar; tz: string };
}

export const newScheduleCache = (): ScheduleCache => ({ timers: new Map(), now: null });

/**
 * Track D Task 16: the run's timers. Entering a state writes one `run_timers` row per `state_timers` row of that state
 * (`due_at = now + after_minutes`, or `addBusinessMinutes` in the workspace's `settings.timezone` and `settings.businessHours`);
 * every move and a cancel end the run's live timers. The live statuses are `pending` (not yet swept) and `enqueued`
 * (`private.enqueue_due_timers()` queued its job, Task 16b); `fired` and `cancelled` are final.
 */
@Injectable()
export class TimersService {
  readonly #logger = new Logger(TimersService.name);

  /**
   * One `run_timers` row per timer of `stateId` (in the run's version). Returns how many were written.
   * `opts.from` (CE-M2, an adopted run) is the clock the timers count from instead of now: `due_at = max(now, from + after)`, so a
   * timer already overdue is due now. With no `opts` the behaviour is exactly the entry of a state.
   */
  async schedule(tx: Transaction<DB>, run: RunRow, stateId: string, opts: { from?: Date; cache?: ScheduleCache } = {}): Promise<number> {
    const { now, due } = await this.plan(tx, run, stateId, opts);
    for (const t of due) {
      const dueAt = t.dueAt.getTime() < now.getTime() ? now : t.dueAt; // overdue at adoption: due now (a normal entry is never in the past)
      await sql`
        insert into public.run_timers (workspace_id, run_id, timer_id, due_at)
        values (${run.workspace_id}::uuid, ${run.id}::uuid, ${t.timerId}::uuid, ${dueAt})`.execute(tx);
    }
    return due.length;
  }

  /**
   * MIG1-T4: when each timer of `stateId` would be due, counting from `opts.from` (default now), without writing anything and
   * without clamping to now. A caller that holds an overdue run back (`overduePolicy: 'hold'`) looks for a `dueAt` before `now`.
   */
  async plan(
    tx: Transaction<DB>,
    run: RunRow,
    stateId: string,
    opts: { from?: Date; cache?: ScheduleCache } = {},
  ): Promise<{ now: Date; due: { timerId: string; dueAt: Date }[] }> {
    const ws = run.workspace_id;
    // T11b: an import schedules hundreds of runs at the same few states in one transaction: the state's timers are read once
    const cacheKey = `${run.version_id}:${stateId}`;
    const timers =
      opts.cache?.timers.get(cacheKey) ??
      (await tx
        .selectFrom('state_timers')
        .select(['id', 'after_minutes', 'business_hours'])
        .where('workspace_id', '=', ws)
        .where('version_id', '=', run.version_id)
        .where('state_id', '=', stateId)
        .orderBy('created_at')
        .orderBy('id')
        .execute());
    opts.cache?.timers.set(cacheKey, timers);
    // the transaction's clock: the same instant `run_timers.created_at` gets
    const now = opts.cache?.now ?? (await sql<{ now: Date }>`select now() as now`.execute(tx)).rows[0].now;
    if (opts.cache) opts.cache.now = now;
    if (timers.length === 0) return { now, due: [] };
    const calendar = timers.some((t) => t.business_hours) ? (opts.cache?.calendar ?? (await this.#calendar(tx, ws))) : null;
    if (opts.cache && calendar) opts.cache.calendar = calendar;
    const origin = opts.from ?? now;
    const due = timers.map((t) => {
      let dueAt = new Date(origin.getTime() + t.after_minutes * 60_000);
      if (t.business_hours && calendar) {
        try {
          dueAt = addBusinessMinutes(origin, t.after_minutes, calendar.cal, calendar.tz);
        } catch {
          // a span beyond the scan window: plain minutes, never a failed move
          this.#logger.warn(`timer ${t.id}: ${t.after_minutes} business minutes exceed the scan window; using plain minutes`);
        }
      }
      return { timerId: t.id, dueAt };
    });
    return { now, due };
  }

  /** The run's `pending` and `enqueued` timers become `cancelled` (a `fired` one stays). Returns how many changed. */
  async cancelPending(tx: Transaction<DB>, runId: string, workspaceId?: string): Promise<number> {
    if (workspaceId) await clearMigrationOverdue(tx, workspaceId, runId); // MIG1-T4: the held timers are moot once the run moves
    const r = await sql<{ id: string }>`
      update public.run_timers set status = 'cancelled'
      where (${workspaceId ?? null}::uuid is null or workspace_id = ${workspaceId ?? null}::uuid) and run_id = ${runId}::uuid and status in ('pending', 'enqueued')
      returning id`.execute(tx);
    return r.rows.length;
  }

  /** The workspace's time zone and business calendar; a setting that does not parse is the default (UTC, Mon-Fri 09:00-18:00), warned, never a failed move. */
  async #calendar(tx: Transaction<DB>, ws: string): Promise<{ cal: BusinessCalendar; tz: string }> {
    const raw = (await sql<{ settings: unknown }>`select settings from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.settings;
    // the two fields are read on their own: an invalid unrelated setting (or a bad calendar) does not reset the other
    const fields = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const zone = WorkspaceSettingsSchema.shape.timezone.safeParse(fields.timezone);
    const hours = WorkspaceSettingsSchema.shape.businessHours.safeParse(fields.businessHours);
    if (!zone.success || !hours.success) this.#logger.warn(`workspace ${ws} has an invalid timezone or businessHours setting; timers use the default for it`);
    const parsed = { data: { timezone: zone.success ? zone.data : undefined, businessHours: hours.success ? hours.data : undefined } };
    const tz = parsed.data.timezone ?? 'UTC';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
    } catch {
      this.#logger.warn(`workspace ${ws} has an invalid settings.timezone; timers use UTC`);
      return { cal: parsed.data.businessHours ?? DEFAULT_BUSINESS_CALENDAR, tz: 'UTC' };
    }
    return { cal: parsed.data.businessHours ?? DEFAULT_BUSINESS_CALENDAR, tz };
  }
}

/** `applyMove` hook, order 10: the run left its state, so its live timers are cancelled (before the new state's are written). */
@Injectable()
export class TimersCancelHook implements RunMoveHook {
  readonly order = 10;
  constructor(private readonly timers: TimersService) {}
  async onMove(tx: Transaction<DB>, m: MoveSpec, _r: MoveResult): Promise<void> {
    await this.timers.cancelPending(tx, m.run.id, m.run.workspace_id);
  }
}

/** `applyMove` hook, order 30: the entered state's timers start (a run that ended has none). */
@Injectable()
export class TimersScheduleHook implements RunMoveHook {
  readonly order = 30;
  constructor(private readonly timers: TimersService) {}
  async onMove(tx: Transaction<DB>, m: MoveSpec, r: MoveResult): Promise<void> {
    if (r.run.status !== 'running') return;
    await this.timers.schedule(tx, r.run, m.to.id);
  }
}
