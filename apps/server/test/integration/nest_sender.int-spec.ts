import { senderFromEnv } from "../../src/modules/integrations/channels/sender.port";
import { type Mocks, startMocks } from "../support/mocks";

// CE-I3 T2: the real senderFromEnv + NestSender against the Nest mock (scripts/mocks/routes/nest.mjs).
describe("[integrations] Nest sender against the mock", () => {
  const KEY = "sk-nest-int-secret";
  let mocks: Mocks;
  const sender = () =>
    senderFromEnv({
      NEST_API_BASE: mocks.url,
      NEST_API_KEY: KEY,
      NODE_ENV: "test",
    } as NodeJS.ProcessEnv);
  const msg = (over: Record<string, string> = {}) => ({
    channel: "sms" as const,
    to: "+919000000008",
    body: "Your code is 123456",
    idempotencyKey: "int-1",
    ...over,
  });

  beforeAll(async () => {
    mocks = await startMocks();
  });
  afterAll(async () => {
    await mocks?.close();
  });
  beforeEach(async () => {
    await mocks.reset();
    await fetch(`${mocks.url}/nest/_admin/reset`, { method: "POST" });
  });

  test("sms, whatsapp and (opt-in) email are delivered", async () => {
    const s = senderFromEnv({
      NEST_API_BASE: mocks.url,
      NEST_API_KEY: KEY,
      NEST_EMAIL: "true",
      NODE_ENV: "test",
    } as NodeJS.ProcessEnv);
    expect(await s.send(msg())).toMatchObject({
      status: "sent",
      providerMessageId: expect.stringMatching(/^NST-\d{5}$/),
    });
    expect(
      await s.send(msg({ channel: "whatsapp", idempotencyKey: "int-2" })),
    ).toMatchObject({ status: "sent" });
    expect(
      await s.send(
        msg({
          channel: "email",
          to: "a@example.com",
          subject: "Hi",
          idempotencyKey: "int-3",
        }),
      ),
    ).toMatchObject({ status: "sent" });
    const sent = (await (
      await fetch(`${mocks.url}/nest/_admin/messages`)
    ).json()) as { items: { channel: string; status: string }[] };
    expect(sent.items.map((m) => [m.channel, m.status])).toEqual([
      ["sms", "delivered"],
      ["whatsapp", "delivered"],
      ["email", "delivered"],
    ]);
  });

  test("a number the vendor cannot deliver to ends failed at the vendor; the send itself was accepted", async () => {
    expect(
      await sender().send(
        msg({ to: "+919000000000", idempotencyKey: "int-bad" }),
      ),
    ).toMatchObject({ status: "sent" });
    const sent = (await (
      await fetch(`${mocks.url}/nest/_admin/messages`)
    ).json()) as { items: { status: string }[] };
    expect(sent.items[0]?.status).toBe("failed");
  });

  test("a wrong request is a permanent failure; a vendor 503 is retryable; neither echoes the key", async () => {
    const s = sender();
    const bad = await s.send(msg({ to: "+9" }));
    expect(bad).toMatchObject({
      status: "failed",
      code: "invalid_message",
      retryable: false,
    });
    await mocks.fault({
      method: "POST",
      path: "/nest/v1/messages",
      status: 503,
      times: 1,
    });
    const down = await s.send(msg({ idempotencyKey: "int-503" }));
    expect(down).toMatchObject({
      status: "failed",
      code: "provider_error",
      retryable: true,
    });
    expect(JSON.stringify([bad, down])).not.toContain(KEY);
    expect(await s.send(msg({ idempotencyKey: "int-503" }))).toMatchObject({
      status: "sent",
    });
  });

  test("the same idempotency key reaches the vendor once; the credential is not in the request log", async () => {
    const s = sender();
    await Promise.all([s.send(msg()), s.send(msg())]);
    await s.send(msg());
    const sent = (await (
      await fetch(`${mocks.url}/nest/_admin/messages`)
    ).json()) as { items: unknown[] };
    expect(sent.items).toHaveLength(1);
    const log = await mocks.requests();
    expect(log.length).toBeGreaterThan(0);
    expect(JSON.stringify(log)).not.toContain(KEY);
  });

  test("a redirect from the vendor is not followed", async () => {
    await mocks.fault({
      method: "POST",
      path: "/nest/v1/messages",
      status: 307,
      times: 1,
    });
    expect(
      await sender().send(msg({ idempotencyKey: "int-redirect" })),
    ).toMatchObject({ status: "failed", retryable: true });
  });
});
