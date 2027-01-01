import { io as connectClient, type Socket } from 'socket.io-client';
import { RealtimeService } from '../../src/modules/realtime/realtime.service';
import { createTestApp, type TestApp } from '../support/app';
import { closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { SEED, tokenFor } from '../support/tokens';

// [platform] RealtimeService over the real gateway: real sockets, real access checks. Replaces the Supabase-era spec.

describe('[platform] realtime: server emits reach the right room only', () => {
  let t: TestApp;
  let rt: RealtimeService;
  let port: number;
  let wsA: string; // alice's workspace
  let wsB: string; // bob's workspace, alice is not a member
  let tableA: string;
  const sockets: Socket[] = [];

  const connect = async (user: 'alice' | 'bob'): Promise<Socket> => {
    const s = connectClient(`http://127.0.0.1:${port}`, { path: '/v1/realtime', transports: ['websocket'], auth: { token: await tokenFor(user) }, reconnection: false });
    sockets.push(s);
    await new Promise<void>((ok, fail) => {
      s.once('connect', ok);
      s.once('connect_error', fail);
    });
    return s;
  };
  const subscribe = (s: Socket, topic: string): Promise<{ ok: boolean; code?: string }> => s.timeout(5000).emitWithAck('subscribe', { topic });
  /** Events of `name` seen on `s` during the next `ms`. */
  const collect = (s: Socket, name: string, ms = 400): { seen: unknown[]; done: Promise<unknown[]> } => {
    const seen: unknown[] = [];
    s.on(name, (p) => seen.push(p));
    return { seen, done: new Promise((ok) => setTimeout(() => ok(seen), ms)) };
  };

  beforeAll(async () => {
    t = await createTestApp();
    rt = t.app.get(RealtimeService);
    port = (t.app.getHttpServer().address() as { port: number }).port;
    wsA = (await makeWorkspace('alice')).id;
    wsB = (await makeWorkspace('bob')).id;
    tableA = (await makeTable(wsA, 'alice', 'rt_probe')).id;
  });
  afterAll(async () => {
    sockets.forEach((s) => s.close());
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  it('row_changed, run_changed and notification reach their rooms with id-only payloads', async () => {
    const alice = await connect('alice');
    expect(await subscribe(alice, `ws:${wsA}:table:${tableA}`)).toEqual({ ok: true });
    expect(await subscribe(alice, `ws:${wsA}:runs`)).toEqual({ ok: true });
    expect(await subscribe(alice, `user:${SEED.users.alice}`)).toEqual({ ok: true });
    const rows = collect(alice, 'row_changed');
    const runs = collect(alice, 'run_changed');
    const notes = collect(alice, 'notification');
    await rt.notifyRowChanged(wsA, tableA, 'ROW1', 'updated');
    await rt.notifyRun(wsA, 'RUN1');
    await rt.notifyUser(wsA, SEED.users.alice, 'NOTE1');
    expect(await rows.done).toEqual([{ table_id: tableA, row_id: 'ROW1', op: 'updated', lsn: null, topic: `ws:${wsA}:table:${tableA}` }]);
    expect(await runs.done).toEqual([{ run_id: 'RUN1', lsn: null, topic: `ws:${wsA}:runs` }]);
    expect(await notes.done).toEqual([{ id: 'NOTE1', lsn: null, topic: `user:${SEED.users.alice}` }]);
  });

  it("another workspace's rooms are refused, and its emits never reach alice", async () => {
    const alice = await connect('alice');
    expect(await subscribe(alice, `ws:${wsB}:runs`)).toMatchObject({ ok: false });
    expect(await subscribe(alice, `user:${SEED.users.bob}`)).toMatchObject({ ok: false });
    expect(await subscribe(alice, `ws:${wsA}:runs`)).toEqual({ ok: true });
    const runs = collect(alice, 'run_changed');
    const notes = collect(alice, 'notification');
    await rt.notifyRun(wsB, 'RUN_B');
    await rt.notifyRun(wsA, 'RUN_A');
    expect(await runs.done).toEqual([{ run_id: 'RUN_A', lsn: null, topic: `ws:${wsA}:runs` }]);
    expect(await notes.done).toEqual([]);
  });

  it('notifyUser to a user who is not a member of the workspace sends nothing', async () => {
    const bob = await connect('bob');
    expect(await subscribe(bob, `user:${SEED.users.bob}`)).toEqual({ ok: true });
    const notes = collect(bob, 'notification');
    await rt.notifyUser(wsA, SEED.users.bob, 'NOTE_X'); // bob is not in alice's workspace
    expect(await notes.done).toEqual([]);
    await rt.notifyUser(wsB, SEED.users.bob, 'NOTE_OK');
    await new Promise((r) => setTimeout(r, 300));
    expect(notes.seen).toEqual([{ id: 'NOTE_OK', lsn: null, topic: `user:${SEED.users.bob}` }]);
  });
});
