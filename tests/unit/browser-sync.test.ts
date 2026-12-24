import { expect, test } from 'bun:test';
import { createThreadSync } from '../../public/codex/conversation/thread-sync';
import { createTransport, createTransportState } from '../../public/codex/core/transport';
import type { Params } from '../../shared/contracts';

function fixture(rpc: (method: string, params: Params) => Promise<unknown>) {
  const state = { connected: true, active: { id: 'one' } };
  const pages: Params[] = [],
    snapshots: Params[] = [];
  let revision = 0;
  const sync = createThreadSync({
    state,
    rpc,
    hidden: () => false,
    getRevision: () => revision,
    getParams: () => ({ limit: 50 }),
    applyThreadPage: (page) => pages.push(page),
    syncTurnSnapshot: (turn) => snapshots.push(turn),
  });
  return { state, sync, pages, snapshots, invalidate: () => revision++ };
}

test('concurrent list refreshes share a read and ignore obsolete revisions and disconnected responses', async () => {
  let count = 0;
  const { sync, state, pages, invalidate } = fixture(async () => ({ data: [++count] }));
  try {
    const first = sync.refreshThreadList();
    expect(sync.refreshThreadList()).toBe(first);
    invalidate();
    await first;
    expect(count).toBe(1);
    expect(pages).toEqual([]);
    const second = sync.refreshThreadList();
    state.connected = false;
    sync.pauseThreadSync();
    await second;
    await sync.refreshThreadList();
    expect(count).toBe(2);
    expect(pages).toEqual([]);
    state.connected = true;
    await sync.refreshThreadList();
    expect(pages).toEqual([{ data: [3] }]);
  } finally {
    sync.pauseThreadSync();
  }
});

test('a stale live read does not block navigation or start a second read after switching threads', async () => {
  const calls: string[] = [];
  let release!: (value: unknown) => void;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const { sync, state, snapshots } = fixture(async (method, params) => {
    calls.push(method + '/' + params.threadId);
    if (params.threadId === 'one') return held;
    if (method === 'host/thread/live') return { active: true, turn: { id: 'last', status: 'inProgress' } };
    return { data: [{ id: 'last', status: 'completed' }] };
  });
  try {
    const first = sync.syncActiveThread();
    expect(sync.syncActiveThread()).toBe(first);
    state.active = { id: 'two' };
    sync.resetActiveThreadSync();
    await sync.syncActiveThread();
    release({ active: true, turn: { id: 'stale' } });
    await first;
    expect(calls).toEqual(['host/thread/live/one', 'host/thread/live/two', 'thread/turns/list/two']);
    await sync.syncActiveThread();
    expect(snapshots).toEqual([{ id: 'last', status: 'completed' }]);
  } finally {
    sync.pauseThreadSync();
  }
});

test('older App Servers can supply the latest turn via thread/read', async () => {
  const { sync, snapshots } = fixture(async (method) => {
    if (method === 'thread/read') return { thread: { turns: [{ id: 'first' }, { id: 'last' }] } };
    throw new Error('method unavailable');
  });
  try {
    await sync.syncActiveThread();
    expect(snapshots).toEqual([{ id: 'last' }]);
  } finally {
    sync.pauseThreadSync();
  }
});

test('a temporary history timeout does not fall back to a full conversation read', async () => {
  const calls: string[] = [];
  const { sync, snapshots } = fixture(async method => {
    calls.push(method);
    if (method === 'host/thread/live') return { active: true, turn: { id: 'live', status: 'inProgress' } };
    throw new Error('Codex request timed out');
  });
  try {
    await sync.syncActiveThread();
    expect(calls).toEqual(['host/thread/live', 'thread/turns/list']);
    expect(snapshots).toEqual([{ id: 'live', status: 'inProgress' }]);
  } finally { sync.pauseThreadSync(); }
});

test('browser RPC expires missing responses and never replays a submitted turn', async () => {
  const state = createTransportState();
  const sent: string[] = [];
  state.ws = { readyState: WebSocket.OPEN, send: (message: string) => sent.push(message) } as unknown as WebSocket;
  const transport = createTransport(state, { onStatus() {}, onNotification() {}, onServerRequest() {} }, 30);
  await expect(transport.rpc('turn/start')).rejects.toThrow('timed out');
  expect(state.pending.size).toBe(0);
  expect(sent).toHaveLength(1);
  const next = transport.rpc<string>('thread/read');
  state.pending.get(2)?.resolve('ready');
  expect(await next).toBe('ready');
  expect(state.pending.size).toBe(0);
  transport.close();
});

test('transport close releases timers, sockets and pending requests', async () => {
  const state = createTransportState();
  state.ws = { readyState: WebSocket.OPEN, send() {}, close() {} } as unknown as WebSocket;
  const transport = createTransport(state, { onStatus() {}, onNotification() {}, onServerRequest() {} }, 5000);
  const pending = transport.rpc('thread/read');
  transport.close();
  await expect(pending).rejects.toMatchObject({ silentTransportSwitch: true });
  expect(state.pending.size).toBe(0);
  expect(state.ws).toBeNull();
});

test('hidden pages defer scheduled reads, visibility and reconnect can refresh immediately', async () => {
  let hidden = true;
  const calls: string[] = [];
  const sync = createThreadSync({
    state: { connected: true, active: { id: 'one' } },
    hidden: () => hidden,
    rpc: async (method) => {
      calls.push(method);
      return { data: [] };
    },
    getRevision: () => 1,
    getParams: () => ({}),
    applyThreadPage() {},
    syncTurnSnapshot() {},
  });
  try {
    sync.scheduleThreadListRefresh(0);
    sync.scheduleActiveThreadSync(0);
    await Bun.sleep(20);
    expect(calls).toEqual([]);
    hidden = false;
    sync.scheduleThreadListRefresh(0);
    sync.scheduleActiveThreadSync(0);
    await Bun.sleep(30);
    expect(calls.sort()).toEqual(['host/thread/live', 'thread/list', 'thread/turns/list']);
    sync.scheduleThreadListRefresh(0);
    sync.scheduleActiveThreadSync(0);
    sync.pauseThreadSync();
    await Bun.sleep(20);
    expect(calls).toHaveLength(3);
  } finally {
    sync.pauseThreadSync();
  }
});

test('a late read cannot revive a completed turn or replace the newer active turn', async () => {
  let release!: (result: unknown) => void;
  const response = new Promise((resolve) => {
    release = resolve;
  });
  let result: unknown = response;
  const { sync, snapshots } = fixture(async (method) => (method === 'host/thread/live' ? null : result));
  try {
    const read = sync.syncActiveThread();
    await Bun.sleep(0);
    sync.noteTurnEvent('one', 'a', 'completed');
    sync.noteTurnEvent('one', 'b', 'started');
    release({ data: [{ id: 'a', status: 'inProgress' }] });
    await read;
    await sync.syncActiveThread();
    expect(snapshots).toHaveLength(0);
    result = { data: [{ id: 'b', status: 'inProgress' }] };
    await sync.syncActiveThread();
    expect(snapshots.map((t) => t.id)).toEqual(['b']);
  } finally {
    sync.pauseThreadSync();
  }
});

test('approval waits for a correlated reply, expires and never replays', async () => {
  const state = createTransportState();
  const sent: { id: number; requestId: number }[] = [];
  state.ws = {
    readyState: WebSocket.OPEN,
    send: (raw: string) => sent.push(JSON.parse(raw)),
  } as unknown as WebSocket;
  const transport = createTransport(state, { onStatus() {}, onNotification() {}, onServerRequest() {} }, 40);
  const first = transport.respondToCodex(42, { decision: 'decline' });
  expect(sent[0].requestId).toBe(42);
  expect(state.pending.size).toBe(1);
  state.pending.get(sent[0].id)?.reject(new Error('already answered'));
  await expect(first).rejects.toThrow('already answered');
  await expect(transport.respondToCodex(43, {})).rejects.toThrow('timed out');
  expect(sent).toHaveLength(2);
  expect(state.pending.size).toBe(0);
});
