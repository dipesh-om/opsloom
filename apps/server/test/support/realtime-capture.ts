import type { INestApplication } from '@nestjs/common';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway';

export interface Emitted {
  topic: string;
  event: string;
  payload: Record<string, unknown>;
}

/** Replaces the gateway's socket.io server with a recorder: every `io.to(topic).emit(event, payload)` is pushed on the returned list. */
export function captureRealtime(app: INestApplication): Emitted[] {
  const emitted: Emitted[] = [];
  const gateway = app.get(RealtimeGateway);
  gateway.server = {
    to: (topic: string) => ({ emit: (event: string, payload: Record<string, unknown>) => void emitted.push({ topic, event, payload }) }),
  } as unknown as RealtimeGateway['server'];
  return emitted;
}
