import { realtimeTopics } from '@wb/types';
import { parseTopic } from './realtime-topic';

const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';

describe('[platform] realtime topic parser', () => {
  it('parses every topic realtimeTopics builds', () => {
    expect(parseTopic(realtimeTopics.user(A))).toEqual({ kind: 'user', userId: A, topic: `user:${A}` });
    expect(parseTopic(realtimeTopics.runs(A))).toEqual({ kind: 'runs', ws: A, topic: `ws:${A}:runs` });
    expect(parseTopic(realtimeTopics.inflow(A))).toEqual({ kind: 'inflow', ws: A, topic: `ws:${A}:inflow` });
    expect(parseTopic(realtimeTopics.table(A, B))).toEqual({ kind: 'table', ws: A, tableId: B, topic: `ws:${A}:table:${B}` });
  });

  it('canonicalises ids to lower case', () => {
    expect(parseTopic(`ws:${A.toUpperCase()}:table:${B.toUpperCase()}`)?.topic).toBe(`ws:${A}:table:${B}`);
  });

  it.each([
    ['empty', ''],
    ['no colon', 'runs'],
    ['unknown kind', `ws:${A}:nope`],
    ['non-uuid user', 'user:alice'],
    ['non-uuid ws', 'ws:acme:runs'],
    ['table without id', `ws:${A}:table:`],
    ['table non-uuid', `ws:${A}:table:t1`],
    ['trailing segment', `ws:${A}:runs:extra`],
    ['leading space', ` user:${A}`],
    ['newline suffix', `user:${A}\n`],
    ['wildcard', 'ws:*:runs'],
    ['too long', `user:${A}${'a'.repeat(300)}`],
  ])('rejects %s', (_n, t) => {
    expect(parseTopic(t)).toBeNull();
  });

  it.each([[undefined], [null], [42], [{}], [['user:x']]])('rejects non-string %p', (t) => {
    expect(parseTopic(t)).toBeNull();
  });
});
