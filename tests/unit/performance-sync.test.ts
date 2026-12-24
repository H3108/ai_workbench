import { expect, test } from 'bun:test';
import { createThreadListCache } from '../../server/codex/thread-list-cache';
import { createEventReplay } from '../../server/web/event-replay';

test('thread lists share reads and return ordered changes against the previous revision', async () => {
  let now = 0, calls = 0;
  let data = [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }];
  const cache = createThreadListCache(async () => { calls++; return { data, nextCursor: null }; }, () => now);
  const [first, second] = await Promise.all([cache.list({ limit: 50 }), cache.list({ limit: 50 })]);
  expect(first).toEqual(second);
  expect(calls).toBe(1);
  expect(await cache.list({ limit: 50, webuiListRevision: first.revision })).toEqual({ revision: first.revision, unchanged: true });
  now += 1000;
  data = [{ id: 'two', name: 'Two' }, { id: 'three', name: 'Three' }];
  expect(await cache.list({ limit: 50, webuiListRevision: first.revision })).toMatchObject({
    order: ['two', 'three'], changed: [{ id: 'three', name: 'Three' }], nextCursor: null,
  });
  expect(calls).toBe(2);
});

test('event recovery is ordered, bounded, and includes completed items only for the selected thread', () => {
  const replay = createEventReplay();
  const cursor = replay.cursor();
  const turn = { id: 'turn', items: [{ id: 'message', text: 'done' }] };
  replay.record({ type: 'codex/notification', payload: { method: 'item/agentMessage/delta', params: { delta: 'partial' } } });
  replay.record({ type: 'codex/notification', payload: { method: 'turn/completed', params: { threadId: 'one', turn } } });
  const own = replay.after(cursor, 'one');
  expect(own).toHaveLength(1);
  expect(JSON.parse(own[0]).payload.params.turn).toEqual(turn);
  expect(JSON.parse(replay.after(cursor, 'two')[0]).payload.params.turn).toEqual({ id: 'turn' });
  expect(replay.after(replay.cursor())).toEqual([]);
  expect(replay.after('old:0')).toEqual([]);
});
