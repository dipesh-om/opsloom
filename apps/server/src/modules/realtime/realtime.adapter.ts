import type { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { Server, ServerOptions } from 'socket.io';
import { RealtimeRedis } from './realtime.redis';
import type { Env } from '../../config/env';

/**
 * Socket.IO adapter for the Nest HTTP server: the gateway's static options (path, websocket-only) plus what needs the
 * environment, the CORS origins (`BUILDER_URL`, `OPS_URL`, no credentials) and a small message size cap.
 */
export class RealtimeIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly env: Pick<Env, 'BUILDER_URL' | 'OPS_URL'>,
  ) {
    super(app);
    // Redis connections outlive the socket.io server (see `RealtimeRedis.closeWithAdapter`); absent in apps without the gateway.
    this.redis = app.get(RealtimeRedis, { strict: false }) ?? null;
    this.redis?.closeWithAdapter();
  }

  readonly redis: RealtimeRedis | null;

  override async dispose(): Promise<void> {
    await super.dispose();
    await this.redis?.close();
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    // Nest 12 types `options` as a full socket.io `ServerOptions` (required `path`, `serveClient`, ...) though the gateway
    // decorator passes only the keys it sets, and socket.io fills in the rest; hence the assertion on the merged object.
    return super.createIOServer(port, {
      ...options,
      // NB: Socket.IO applies `cors` to the HTTP long-polling handshake only. With `transports: ['websocket']` it has no
      // effect; browsers do not enforce CORS on WebSocket upgrades, so the real origin gate is the token handshake.
      cors: { origin: [this.env.BUILDER_URL, this.env.OPS_URL], credentials: false },
      maxHttpBufferSize: 16 * 1024,
    } as ServerOptions);
  }
}
