import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKOFF_CAP_SECONDS, BATCH_SIZE, EXPIRY_GRACE_SECONDS, HORIZON_DAYS, MAX_ATTEMPTS, MAX_JOB_AGE_SECONDS, MIN_AGE_SECONDS, THROTTLE_BACKOFF_SECONDS, backoffSeconds, pollSeconds } from './reconcile.constants';
import { decide, lookupOperation, parseLookup, type Lookup, type ReconcileRow } from './reconcile.logic';

const BASELINE = join(__dirname, '../../../../../../db/migrations/0001_init.sql');
const NOW = new Date('2026-10-02T12:00:00Z');
const row = (over: Partial<ReconcileRow> = {}): ReconcileRow => ({ status: 'created', providerId: 'plink_1', expiresAt: null, duplicateUnresolved: false, ...over });
const found = (over: Partial<Extract<Lookup, { kind: 'found' }>> = {}): Lookup => ({ kind: 'found', status: 'created', paidMinor: 0, providerId: 'plink_1', paymentUrl: 'https://rzp.example/x', expiresAt: null, payments: [], ...over });

describe('[integrations] reconcile constants', () => {
  test('[integrations] the tick (SQL) and the job (TS) agree on min age, horizon and attempt cap', () => {
    const sql = readFileSync(BASELINE, 'utf8');
    const def = /CREATE FUNCTION private\.enqueue_payment_reconcile\(([\s\S]*?)\)\s*RETURNS integer/.exec(sql)?.[1] ?? '';
    const hms = [Math.floor(MIN_AGE_SECONDS / 3600), Math.floor((MIN_AGE_SECONDS % 3600) / 60), MIN_AGE_SECONDS % 60].map((n) => String(n).padStart(2, '0')).join(':');
    expect(def).toContain(`p_min_age interval DEFAULT '${hms}'::interval`);
    expect(def).toContain(`p_horizon interval DEFAULT '${HORIZON_DAYS} days'::interval`);
    expect(def).toContain(`p_max_attempts integer DEFAULT ${MAX_ATTEMPTS}`);
    expect(BATCH_SIZE).toBeGreaterThan(0);
  });

  test('[integrations] the tick mirrors the job: the same post-action job exclusion age, and both eligibility arms use the partial indexes', () => {
    const sql = readFileSync(BASELINE, 'utf8');
    const tick = /CREATE FUNCTION private\.enqueue_payment_reconcile[\s\S]*?\n\$\$;/.exec(sql)?.[0] ?? '';
    // the job leaves a `creating` request whose live `connector` job is younger than MAX_JOB_AGE_SECONDS; the tick must not wake the
    // connector for such a request (the job would find nothing). Pinned: the same constant, the same statuses, the same kind.
    expect(tick).toContain(`interval '${MAX_JOB_AGE_SECONDS / 3600} hours'`);
    expect(tick).toContain("j.kind = 'connector'");
    expect(tick).toContain("j.status in ('pending', 'failed')");
    // UNION ALL of the open statuses (partial index) and the error + duplicate_unresolved arm (its own partial index)
    expect(tick).toMatch(/union all/i);
    expect(sql).toContain("WHERE (status = ANY (ARRAY['creating'::text, 'created'::text, 'partially_paid'::text]))");
    expect(sql).toContain("WHERE (status = 'error'::text)");
  });

  test('[integrations] a throttled provider backs a row off for minutes, not the failure backoff ladder', () => {
    expect(THROTTLE_BACKOFF_SECONDS).toBe(300);
  });

  test('[integrations] the backoff doubles from 2 minutes and is capped at 6 hours', () => {
    expect([1, 2, 3, 4].map(backoffSeconds)).toEqual([120, 240, 480, 960]);
    expect(backoffSeconds(10)).toBe(BACKOFF_CAP_SECONDS);
    expect(backoffSeconds(1000)).toBe(BACKOFF_CAP_SECONDS);
    expect(backoffSeconds(0)).toBe(120);
  });

  test('[integrations] the poll interval grows with the age of the request', () => {
    expect([0, 3599, 3600, 86_399, 86_400].map(pollSeconds)).toEqual([300, 300, 1800, 1800, 10_800]);
  });
});

describe('[integrations] reconcile lookups', () => {
  test('[integrations] Razorpay looks a request that may have no link up by reference, an open one by id; Cashfree always by order', () => {
    expect(lookupOperation('razorpay', row({ status: 'creating', providerId: null }))).toEqual({ op: 'find_by_reference', byReference: true });
    expect(lookupOperation('razorpay', row({ status: 'error', duplicateUnresolved: true }))).toEqual({ op: 'find_by_reference', byReference: true });
    expect(lookupOperation('razorpay', row({ status: 'created' }))).toEqual({ op: 'fetch_payment_link', byReference: false });
    expect(lookupOperation('razorpay', row({ status: 'partially_paid' }))).toEqual({ op: 'fetch_payment_link', byReference: false });
    expect(lookupOperation('cashfree', row({ status: 'creating' }))).toEqual({ op: 'fetch_order', byReference: false });
  });

  test('[integrations] a provider 429 is throttled: not a failed lookup, so no attempt is counted', () => {
    expect(parseLookup({ ok: false, status: 429 })).toEqual({ kind: 'throttled' });
  });

  test('[integrations] a lookup answer is parsed defensively: anything unreadable is a failure, never "none"', () => {
    expect(parseLookup({ ok: false })).toEqual({ kind: 'failed' });
    expect(parseLookup({ ok: false, status: 502 })).toEqual({ kind: 'failed' });
    expect(parseLookup({ ok: true, output: null })).toEqual({ kind: 'failed' });
    expect(parseLookup({ ok: true, output: { status: 'bogus' } })).toEqual({ kind: 'failed' });
    expect(parseLookup({ ok: true, output: { found: false, status: null } })).toEqual({ kind: 'none' });
    expect(parseLookup({ ok: true, output: { found: true, status: 'paid', amountPaidMinor: 500.9, providerId: 'p', paymentUrl: 'u', expiresAt: '2026-10-03T00:00:00Z' } })).toMatchObject({ kind: 'found', status: 'paid', paidMinor: 500, providerId: 'p', paymentUrl: 'u' });
    expect(parseLookup({ ok: true, output: { status: 'created', amountPaidMinor: -3, expiresAt: 'nonsense' } })).toMatchObject({ kind: 'found', paidMinor: 0, expiresAt: null });
  });
});

describe('[integrations] reconcile decisions', () => {
  test('[integrations] terminal requests are skipped, so paid is never downgraded', () => {
    for (const status of ['paid', 'expired', 'cancelled'] as const) expect(decide('razorpay', row({ status }), found({ status: 'expired' }), NOW)).toEqual({ do: 'skip' });
    expect(decide('razorpay', row({ status: 'error' }), found(), NOW)).toEqual({ do: 'skip' });
  });

  test('[integrations] a failed lookup is a retry, never a state change', () => {
    expect(decide('razorpay', row(), { kind: 'failed' }, NOW)).toEqual({ do: 'retry' });
    expect(decide('razorpay', row(), { kind: 'throttled' }, NOW)).toEqual({ do: 'defer' });
    expect(decide('razorpay', row({ status: 'creating' }), { kind: 'skipped' }, NOW)).toEqual({ do: 'skip' });
  });

  test('[integrations] none gives up a creating request only; an open or unresolved one keeps being asked', () => {
    expect(decide('razorpay', row({ status: 'creating', providerId: null }), { kind: 'none' }, NOW)).toEqual({ do: 'give_up' });
    // a provider id WE stored means the link existed: a lookup that cannot see it is asked again (attempts counted), never parked as error
    expect(decide('cashfree', row({ status: 'creating', providerId: '99' }), { kind: 'none' }, NOW)).toEqual({ do: 'retry' });
    expect(decide('razorpay', row({ status: 'created' }), { kind: 'none' }, NOW)).toEqual({ do: 'retry' });
    expect(decide('razorpay', row({ status: 'error', duplicateUnresolved: true }), { kind: 'none' }, NOW)).toEqual({ do: 'retry' });
  });

  test('[integrations] found adopts a creating or unresolved request and only applies to an open one', () => {
    expect(decide('razorpay', row({ status: 'creating' }), found(), NOW)).toEqual({ do: 'apply', adopt: true, status: 'created', paidMinor: 0 });
    expect(decide('razorpay', row({ status: 'error', duplicateUnresolved: true }), found({ status: 'paid', paidMinor: 500 }), NOW)).toEqual({ do: 'apply', adopt: true, status: 'paid', paidMinor: 500 });
    expect(decide('razorpay', row({ status: 'partially_paid' }), found({ status: 'partially_paid', paidMinor: 200 }), NOW)).toEqual({ do: 'apply', adopt: false, status: 'partially_paid', paidMinor: 200 });
  });

  test('[integrations] a Cashfree order still active for a creating request is recorded but stays creating (the create resumes its QR step)', () => {
    expect(decide('cashfree', row({ status: 'creating', providerId: null }), found({ status: 'created' }), NOW)).toEqual({ do: 'apply', adopt: true, status: 'creating', paidMinor: 0 });
    expect(decide('cashfree', row({ status: 'creating', providerId: null }), found({ status: 'paid', paidMinor: 100 }), NOW)).toMatchObject({ do: 'apply', adopt: true, status: 'paid' });
  });

  test('[integrations] a Cashfree order active for an error + duplicate_unresolved request is also not marked created without a QR', () => {
    const dup = row({ status: 'error', providerId: null, duplicateUnresolved: true });
    expect(decide('cashfree', dup, found({ status: 'created' }), NOW)).toEqual({ do: 'apply', adopt: true, status: 'creating', paidMinor: 0 });
    // a paid or terminal order is applied as it is
    expect(decide('cashfree', dup, found({ status: 'paid', paidMinor: 100 }), NOW)).toMatchObject({ do: 'apply', adopt: true, status: 'paid' });
    // Razorpay has a link with its URL at once, so it is adopted as created
    expect(decide('razorpay', dup, found({ status: 'created' }), NOW)).toMatchObject({ adopt: true, status: 'created' });
  });

  test('[integrations] the expiry sweep: unpaid created past expiry plus the grace, while the provider still shows it open', () => {
    const past = new Date(NOW.getTime() - (EXPIRY_GRACE_SECONDS + 1) * 1000);
    const near = new Date(NOW.getTime() - (EXPIRY_GRACE_SECONDS - 1) * 1000);
    expect(decide('razorpay', row({ expiresAt: past }), found(), NOW)).toMatchObject({ status: 'expired' });
    expect(decide('razorpay', row({ expiresAt: near }), found(), NOW)).toMatchObject({ status: 'created' });
    expect(decide('razorpay', row({ expiresAt: null }), found({ expiresAt: past }), NOW)).toMatchObject({ status: 'expired' });
    // a partially paid request is never swept; a paid answer from the provider wins over the clock
    expect(decide('razorpay', row({ status: 'partially_paid', expiresAt: past }), found({ status: 'partially_paid', paidMinor: 1 }), NOW)).toMatchObject({ status: 'partially_paid' });
    expect(decide('razorpay', row({ expiresAt: past }), found({ status: 'paid', paidMinor: 500 }), NOW)).toMatchObject({ status: 'paid' });
  });
});
