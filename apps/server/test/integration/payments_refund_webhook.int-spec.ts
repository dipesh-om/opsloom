// CE-L5c: refund webhooks (refund.created / processed / failed) settle refund rows through the provider's own list, against the Razorpay mock of scripts/mocks (nothing live).
import { randomUUID } from "node:crypto";
import type { ExecuteResult } from "@wb/types";
import { createTestApp, type TestApp } from "../support/app";
import { adminSql } from "../support/db";
import {
  dropCreatedWorkspaces,
  grantPermissionRole,
  makeWorkspace,
  setRoleKeys,
} from "../support/factories";
import { as } from "../support/http";
import { SEED } from "../support/tokens";
import type { SeedUser } from "../support/tokens";
import { type Mocks, startMocks } from "../support/mocks";
import { drainQueue } from "../support/jobs";
import { DbService } from "../../src/db/db.service";
import { RefundSettler } from "../../src/modules/integrations/payments/refund-settle";
import { PaymentsWebhookLimiter } from "../../src/modules/integrations/payments/webhook.limiter";

const RZP_API_SECRET = "rzp_sec_Zx9+q/w e!";
const URL_OF = (id: string) => `/v1/integrations/webhooks/${id}`;
const CFG = {
  clearingAccount: "pg_clearing",
  revenueAccount: "pg_revenue",
  bucket: "settle",
};
const AMOUNT = 50_000;

interface Conn {
  id: string;
  key: string;
  whSecret: string;
}
interface Paid {
  requestId: string;
  providerId: string;
  paymentId: string;
}

describe("[integrations] refund webhooks (CE-L5c)", () => {
  let t: TestApp;
  let mocks: Mocks;
  let limiter: PaymentsWebhookLimiter;
  let ws: string;
  let other: string;
  let rzp: Conn;
  const uid = () => randomUUID().replace(/-/g, "").slice(0, 10);
  const admin = (path: string, body?: unknown, method = "POST") =>
    fetch(`${mocks.url}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const adminJson = async <T = unknown>(
    path: string,
    body?: unknown,
  ): Promise<T> => (await admin(path, body)).json() as Promise<T>;
  const providerRefunds = async () =>
    (
      (await (
        await admin("/__mock/razorpay/refunds", undefined, "GET")
      ).json()) as {
        refunds: { id: string; amount: number; payment_id: string }[];
      }
    ).refunds;

  const install = async (w: string): Promise<Conn> => {
    const r = await as("alice")
      .post(`/v1/workspaces/${w}/payments/connectors`)
      .send({
        provider: "razorpay",
        environment: "sandbox",
        name: "Razorpay",
        keyId: `rzp_test_AbCdEf${uid()}`.slice(0, 40),
        secret: RZP_API_SECRET,
      });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(
      `select key from public.connectors where id = $1`,
      [r.body.id],
    );
    return {
      id: r.body.id as string,
      key: c.key,
      whSecret: r.body.webhook.secret as string,
    };
  };
  const seedLedger = async (w: string): Promise<void> => {
    await adminSql(
      `insert into ledger_buckets (workspace_id, key, label, allow_negative) values ($1,'settle','Settlement',true) on conflict do nothing`,
      [w],
    );
    await adminSql(
      `insert into ledger_accounts (workspace_id, key, label, system) values ($1,'pg_clearing','Clearing',false),($1,'pg_revenue','Revenue',false) on conflict do nothing`,
      [w],
    );
  };
  const createLink = async (): Promise<{
    requestId: string;
    providerId: string;
  }> => {
    const r = await as("alice")
      .post("/v1/integrations/execute")
      .send({
        workspace_id: ws,
        operation: `${rzp.key}.create_payment_link`,
        inputs: {
          reference: `ref-${randomUUID()}`,
          amountMinor: AMOUNT,
          description: "Booking 42",
          customer: { name: "Asha Rao" },
        },
      });
    expect(r.status).toBe(200);
    const requestId = (
      (r.body as ExecuteResult).output as { requestId: string }
    ).requestId;
    const [p] = await adminSql<{ provider_id: string }>(
      `select provider_id from public.payment_requests where id = $1`,
      [requestId],
    );
    return { requestId, providerId: p.provider_id };
  };
  /** A request paid at the provider and applied through the signed webhook (so the ledger holds the payment). */
  const paid = async (): Promise<Paid> => {
    const p = await createLink();
    await admin(`/__mock/razorpay/pay/${p.providerId}`, { amount: AMOUNT });
    const d = await adminJson<{
      rawBody: string;
      headers: Record<string, string>;
    }>("/__mock/razorpay/deliver", {
      secret: rzp.whSecret,
      linkId: p.providerId,
      event: "payment_link.paid",
    });
    expect(
      (await t.http.post(URL_OF(rzp.id)).set(d.headers).send(d.rawBody)).status,
    ).toBe(200);
    const [e] = await adminSql<{ payment_id: string }>(
      `select source ->> 'paymentId' as payment_id from ledger_entries where workspace_id = $1 and idempotency_key like $2 order by seq desc limit 1`,
      [ws, `pay:${rzp.id}:%`],
    );
    expect(e?.payment_id).toBeTruthy();
    return { ...p, paymentId: e.payment_id };
  };
  const refund = (
    p: Paid,
    amountMinor: number,
    idempotencyKey = `rf-${randomUUID()}`,
    user: SeedUser = "alice",
    extra: Record<string, unknown> = {},
  ) =>
    as(user)
      .post("/v1/integrations/execute")
      .send({
        workspace_id: ws,
        operation: `${rzp.key}.refund_payment`,
        inputs: {
          requestId: p.requestId,
          paymentId: p.paymentId,
          amountMinor,
          idempotencyKey,
          ...extra,
        },
      });
  const out = (r: { body: unknown }) =>
    (r.body as ExecuteResult).output as {
      refundId: string;
      providerRefundId: string | null;
      amountMinor: number;
      status: string;
      ledgerState: string;
      replayed: boolean;
    };
  /** The call ran and the operation answered that it did not succeed (the executor answers 200 with ok = false). */
  const refused = (r: { status: number; body: unknown }): boolean =>
    r.status === 200 && (r.body as ExecuteResult).ok === false;
  const rows = () =>
    adminSql<{
      id: string;
      status: string;
      ledger_state: string;
      amount_minor: string;
      actor_id: string | null;
      provider_refund_id: string | null;
    }>(
      `select id, status, ledger_state, amount_minor::text, actor_id, provider_refund_id from public.payment_refunds where connector_id = $1 order by created_at, id`,
      [rzp.id],
    );
  const refundEntries = () =>
    adminSql<{
      idempotency_key: string;
      kind: string;
      source: Record<string, any>;
    }>(
      `select idempotency_key, kind, source from ledger_entries where workspace_id = $1 and idempotency_key like $2 order by seq`,
      [ws, `refund:${rzp.id}:%`],
    );
  const balance = async (account: string): Promise<string> =>
    (
      await adminSql<{ b: string }>(
        `select coalesce(sum(l.amount_minor),0)::text b from ledger_lines l join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id where l.workspace_id = $1 and a.key = $2`,
        [ws, account],
      )
    )[0].b;

  let prevBase: string | undefined;
  beforeAll(async () => {
    mocks = await startMocks();
    // the job's native transport reads the provider base lazily from process.env: pin it to the mock for the whole file (never the real API)
    prevBase = process.env.RAZORPAY_API_BASE;
    process.env.RAZORPAY_API_BASE = `${mocks.url}/razorpay/v1`;
    t = await createTestApp({
      env: {
        INTEGRATIONS_ALLOW_PRIVATE: "true",
        RAZORPAY_API_BASE: `${mocks.url}/razorpay/v1`,
        PAYMENTS_ALLOW_LIVE: "false",
        PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: "600",
        BUILDER_URL: "https://builder.example.test",
      },
    });
    limiter = t.app.get(PaymentsWebhookLimiter);
    ws = (await makeWorkspace("alice", { bob: "member" })).id;
    other = (await makeWorkspace("alice")).id;
    await seedLedger(ws);
  });
  beforeEach(async () => {
    rzp = await install(ws);
    expect(
      (
        await as("alice")
          .put(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`)
          .send(CFG)
      ).status,
    ).toBe(200);
  });
  afterEach(async () => {
    await mocks.reset();
    await admin("/__mock/razorpay/links", undefined, "DELETE");
    limiter.reset();
    await setRoleKeys(ws, "bob", []);
    await adminSql(
      `update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'settle'`,
      [ws],
    );
    await adminSql(
      `delete from public.integration_rate where workspace_id = any($1::uuid[])`,
      [[ws, other]],
    );
    await adminSql(
      `delete from public.circuit_breakers where workspace_id = any($1::uuid[])`,
      [[ws, other]],
    );
    await adminSql(
      `delete from public.rate_buckets where workspace_id = any($1::uuid[]) and bucket_key like 'integrations:%'`,
      [[ws, other]],
    );
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
    if (prevBase === undefined) delete process.env.RAZORPAY_API_BASE;
    else process.env.RAZORPAY_API_BASE = prevBase;
  });

  // ---- reconcile helpers ----------------------------------------------------------------------------------------------
  /** Runs one reconcile job for the connector (a key of its own, so the tick's 5-minute bucket never swallows it) and drains it. */
  const reconcile = async (): Promise<{
    status: string;
    result: { refunds?: Record<string, number> } | null;
  }> => {
    const key = `test:reconcile:${randomUUID()}`;
    await adminSql(
      `select private.wb_enqueue_once($1::uuid, 'wb_jobs', 'payments.reconcile', $2, jsonb_build_object('connectorId', $3::text), now())`,
      [ws, key, rzp.id],
    );
    await drainQueue("wb_jobs", { ignoreDelay: true });
    const [j] = await adminSql<{
      status: string;
      result: { refunds?: Record<string, number> } | null;
    }>(
      `select status, result from public.jobs where workspace_id = $1 and idempotency_key = $2`,
      [ws, key],
    );
    return j;
  };
  /** Makes a refund row old enough and due (the job leaves anything idle for under two minutes, and leases what it looked at). */
  const age = (id: string, seconds = 600) =>
    adminSql(
      `update public.payment_refunds set created_at = now() - make_interval(secs => $2), updated_at = now() - make_interval(secs => $2), reconcile_after = null, reconcile_attempts = 0 where id = $1`,
      [id, seconds],
    );
  const state = async (id: string) =>
    (
      await adminSql<{
        status: string;
        ledger_state: string;
        provider_refund_id: string | null;
        reconcile_attempts: number;
      }>(
        `select status, ledger_state, provider_refund_id, reconcile_attempts from public.payment_refunds where id = $1`,
        [id],
      )
    )[0];
  const lines = () =>
    adminSql<{ idempotency_key: string; kind: string }>(
      `select idempotency_key, kind from ledger_entries where workspace_id = $1 and (idempotency_key like $2 or idempotency_key like $3) order by seq`,
      [ws, `refund:${rzp.id}:%`, `refundfail:${rzp.id}:%`],
    );
  const pEvents = (like: string) =>
    adminSql<{ event_key: string; outcome: string }>(
      `select event_key, outcome from public.payment_events where connector_id = $1 and event_key like $2`,
      [rzp.id, like],
    );
  /** A refund whose answer is lost: the provider applied it, the platform holds it as `unknown`. */
  const lost = async (p: Paid, amount: number): Promise<string> => {
    await admin("/__mock/razorpay/lose-refund-answers", { times: 1 });
    expect(refused(await refund(p, amount))).toBe(true);
    const row = (await rows()).filter((r) => r.status === "unknown").at(-1) as {
      id: string;
    };
    expect(row).toBeTruthy();
    return row.id;
  };

  /** A refund whose POST never reached the provider (a 500 before it was applied): the row is `unknown`, nothing is at the provider. */
  const unsent = async (p: Paid, amount: number): Promise<string> => {
    await mocks.fault({
      method: "POST",
      path: `/razorpay/v1/payments/${p.paymentId}/refund`,
      status: 500,
      times: 1,
    });
    expect(refused(await refund(p, amount, "rf-unsent-1"))).toBe(true);
    return (await rows()).filter((r) => r.status === "unknown").at(-1)!.id;
  };
  const listFault = (p: Paid, items: unknown[]) =>
    mocks.fault({
      method: "GET",
      path: `/razorpay/v1/payments/${p.paymentId}/refunds`,
      status: 200,
      times: 1,
      body: { entity: "collection", count: items.length, items },
    });

  /** A signed refund webhook; the body names the refund, `claims` is what it (falsely or not) says about it. */
  const hook = async (
    event: string,
    refundId: string | null,
    p: Paid,
    rowId: string | null,
    claims: Record<string, unknown> = {},
    secret = rzp.whSecret,
    conn = rzp,
  ) => {
    const entity = {
      ...(refundId ? { id: refundId } : {}),
      payment_id: p.paymentId,
      amount: 40_000,
      currency: "INR",
      ...(rowId ? { receipt: rowId, notes: { wb_refund: rowId } } : {}),
      ...claims,
    };
    const d = await adminJson<{
      rawBody: string;
      headers: Record<string, string>;
    }>("/__mock/razorpay/deliver", {
      secret,
      payload: {
        event,
        payload: {
          refund: { entity },
          payment: { entity: { id: p.paymentId } },
        },
      },
    });
    return t.http.post(URL_OF(conn.id)).set(d.headers).send(d.rawBody);
  };
  const evOf = (like: string) =>
    adminSql<{ event_key: string; outcome: string; request_id: string | null }>(
      `select event_key, outcome, request_id from public.payment_events where connector_id = $1 and event_key like $2 order by received_at`,
      [rzp.id, like],
    );

  test("refund.processed for a refund whose answer was lost settles the row from the provider list: processed, posted once; a redelivery changes nothing", async () => {
    const p = await paid();
    const b0 = Number(await balance("pg_revenue"));
    const id = await lost(p, 40_000);
    const [pr] = await providerRefunds();
    const r = await hook("refund.processed", pr.id, p, id);
    expect(r.status).toBe(200);
    expect(await state(id)).toMatchObject({
      status: "processed",
      ledger_state: "posted",
      provider_refund_id: pr.id,
    });
    expect((await evOf("refund.processed:%")).map((e) => e.outcome)).toEqual([
      "applied",
    ]);
    expect((await evOf("refund.processed:%"))[0].request_id).toBe(p.requestId);
    expect(await balance("pg_revenue")).toBe(String(b0 - 40_000));
    expect((await hook("refund.processed", pr.id, p, id)).status).toBe(200);
    expect((await evOf("refund.processed:%")).length).toBe(1);
    expect((await lines()).length).toBe(1);
    expect(
      (
        await adminSql(
          `select 1 from audit_log where workspace_id = $1 and action = 'payment.refund_settled'`,
          [ws],
        )
      ).length,
    ).toBe(1);
  });

  test("refund.failed for a pending refund the ledger took frees its amount and reverses the entry once", async () => {
    const p = await paid();
    const b0 = Number(await balance("pg_revenue"));
    await admin("/__mock/razorpay/new-refund-status", { status: "pending" });
    const o = out(await refund(p, 40_000));
    expect(o).toMatchObject({ status: "pending", ledgerState: "posted" });
    const [pr] = await providerRefunds();
    await admin(`/__mock/razorpay/refunds/${pr.id}/status`, {
      status: "failed",
    });
    expect((await hook("refund.failed", pr.id, p, o.refundId)).status).toBe(
      200,
    );
    expect(await state(o.refundId)).toMatchObject({
      status: "failed",
      ledger_state: "reversed",
    });
    expect(await balance("pg_revenue")).toBe(String(b0));
    expect((await lines()).map((x) => x.idempotency_key.split(":")[0])).toEqual(
      ["refund", "refundfail"],
    );
    expect((await hook("refund.failed", pr.id, p, o.refundId)).status).toBe(
      200,
    );
    expect((await lines()).length).toBe(2);
  });

  test("the body decides nothing: a refund.failed event for a refund the provider has processed leaves it processed", async () => {
    const p = await paid();
    const id = await lost(p, 40_000);
    const [pr] = await providerRefunds();
    expect(
      (
        await hook("refund.failed", pr.id, p, id, {
          status: "failed",
          amount: 1,
        })
      ).status,
    ).toBe(200);
    expect(await state(id)).toMatchObject({
      status: "processed",
      ledger_state: "posted",
    });
  });

  test("a lookup that does not answer stores nothing and is refused with a retryable 503: the redelivery settles the row", async () => {
    const p = await paid();
    const id = await lost(p, 40_000);
    const [pr] = await providerRefunds();
    await mocks.fault({
      method: "GET",
      path: `/razorpay/v1/payments/${p.paymentId}/refunds`,
      status: 500,
      times: 1,
    });
    const first = await hook("refund.processed", pr.id, p, id);
    expect(first.status).toBe(503);
    expect(await evOf("refund.processed:%")).toHaveLength(0);
    expect((await state(id)).status).toBe("unknown");
    // the provider delivers it again: the lookup answers now
    expect((await hook("refund.processed", pr.id, p, id)).status).toBe(200);
    expect(await state(id)).toMatchObject({
      status: "processed",
      ledger_state: "posted",
    });
    expect((await evOf("refund.processed:%")).map((e) => e.outcome)).toEqual([
      "applied",
    ]);
  });

  test("a released (failed, no provider id) row named by an event whose lookup fails is not lost: 503 and nothing stored, then the redelivery revives and posts it", async () => {
    const p = await paid();
    const id = await lost(p, 40_000);
    const [pr] = await providerRefunds();
    await adminSql(
      `update public.payment_refunds set status = 'failed' where id = $1`,
      [id],
    );
    expect((await state(id)).provider_refund_id).toBeNull();
    await mocks.fault({
      method: "GET",
      path: `/razorpay/v1/payments/${p.paymentId}/refunds`,
      status: 500,
      times: 1,
    });
    expect((await hook("refund.processed", pr.id, p, id)).status).toBe(503);
    expect(await evOf("refund.processed:%")).toHaveLength(0);
    // reconcile does not select such a row, so the event is the only way back
    await age(id, 3 * 3600);
    await reconcile();
    expect(await state(id)).toMatchObject({ status: "failed" });
    expect((await hook("refund.processed", pr.id, p, id)).status).toBe(200);
    expect(await state(id)).toMatchObject({
      status: "processed",
      ledger_state: "posted",
      provider_refund_id: pr.id,
    });
    expect((await pEvents("refund:revived:%")).length).toBe(1);
    expect((await lines()).length).toBe(1);
  });

  test("a full page of refunds that does not list ours proves nothing: 503 and nothing stored", async () => {
    const p = await paid();
    const id = await lost(p, 40_000);
    const [pr] = await providerRefunds();
    await mocks.fault({
      method: "GET",
      path: `/razorpay/v1/payments/${p.paymentId}/refunds`,
      status: 200,
      times: 1,
      body: {
        entity: "collection",
        count: 100,
        items: Array.from({ length: 100 }, (_, i) => ({
          id: `rfnd_other${i}`,
          payment_id: p.paymentId,
          amount: 100,
          status: "processed",
          receipt: `other-${i}`,
        })),
      },
    });
    expect((await hook("refund.processed", pr.id, p, id)).status).toBe(503);
    expect(await evOf("refund.processed:%")).toHaveLength(0);
    expect((await hook("refund.processed", pr.id, p, id)).status).toBe(200);
    expect((await state(id)).status).toBe("processed");
  });

  test("an event for a refund this connector does not have is recorded and changes nothing", async () => {
    const p = await paid();
    const id = await lost(p, 40_000);
    expect(
      (await hook("refund.processed", "rfnd_nobody", p, randomUUID())).status,
    ).toBe(200);
    expect((await evOf("refund.processed:%")).map((e) => e.outcome)).toEqual([
      "recorded",
    ]);
    expect((await state(id)).status).toBe("unknown");
  });

  test("a refund row released as never sent but found at the provider is revived by the event: processed, posted, recorded", async () => {
    const p = await paid();
    const id = await lost(p, 40_000);
    const [pr] = await providerRefunds();
    await adminSql(
      `update public.payment_refunds set status = 'failed' where id = $1`,
      [id],
    );
    expect((await hook("refund.processed", pr.id, p, id)).status).toBe(200);
    expect(await state(id)).toMatchObject({
      status: "processed",
      ledger_state: "posted",
      provider_refund_id: pr.id,
    });
    expect((await pEvents("refund:revived:%")).length).toBe(1);
    expect((await lines()).length).toBe(1);
  });

  test("a signed event of another connector (same workspace, or another workspace) cannot settle this connector's refund", async () => {
    const p = await paid();
    const id = await lost(p, 40_000);
    const [pr] = await providerRefunds();
    for (const w of [ws, other]) {
      const otherConn = await install(w);
      const d = await adminJson<{
        rawBody: string;
        headers: Record<string, string>;
      }>("/__mock/razorpay/deliver", {
        secret: otherConn.whSecret,
        payload: {
          event: "refund.processed",
          payload: {
            refund: {
              entity: {
                id: pr.id,
                payment_id: p.paymentId,
                amount: 40_000,
                receipt: id,
                notes: { wb_refund: id },
              },
            },
          },
        },
      });
      expect(
        (await t.http.post(URL_OF(otherConn.id)).set(d.headers).send(d.rawBody))
          .status,
      ).toBe(200);
      expect((await state(id)).status).toBe("unknown");
    }
  });
});
