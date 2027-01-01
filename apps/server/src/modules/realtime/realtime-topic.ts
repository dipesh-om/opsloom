import { realtimeTopics } from '@wb/types';

/** A parsed realtime topic (the grammar of `realtimeTopics`, `packages/types/src/events.ts`), ids lower-cased. */
export type ParsedTopic =
  | { kind: 'user'; userId: string; topic: string }
  | { kind: 'runs'; ws: string; topic: string }
  | { kind: 'inflow'; ws: string; topic: string }
  | { kind: 'table'; ws: string; tableId: string; topic: string };

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const USER_RE = new RegExp(`^user:(${UUID})$`, 'i');
const WS_RE = new RegExp(`^ws:(${UUID}):(runs|inflow)$`, 'i');
const TABLE_RE = new RegExp(`^ws:(${UUID}):table:(${UUID})$`, 'i');

/**
 * Pure parser for a client-supplied topic (supabase-reduction design §10.4). Accepts exactly what `realtimeTopics`
 * builds, with UUID ids; the result's `topic` is rebuilt through `realtimeTopics` from the lower-cased ids, so it is the
 * canonical room name (the same string `RealtimeService` emits to). Anything else, including a non-string, is `null`
 * (the gateway answers it exactly like a topic that does not exist).
 */
export function parseTopic(raw: unknown): ParsedTopic | null {
  if (typeof raw !== 'string' || raw.length > 200) return null;
  let m = USER_RE.exec(raw);
  if (m) {
    const userId = m[1].toLowerCase();
    return { kind: 'user', userId, topic: realtimeTopics.user(userId) };
  }
  m = WS_RE.exec(raw);
  if (m) {
    const ws = m[1].toLowerCase();
    return m[2] === 'runs' ? { kind: 'runs', ws, topic: realtimeTopics.runs(ws) } : { kind: 'inflow', ws, topic: realtimeTopics.inflow(ws) };
  }
  m = TABLE_RE.exec(raw);
  if (m) {
    const ws = m[1].toLowerCase();
    const tableId = m[2].toLowerCase();
    return { kind: 'table', ws, tableId, topic: realtimeTopics.table(ws, tableId) };
  }
  return null;
}
