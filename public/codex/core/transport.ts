import {
  bridgePaths,
  type AgentEvent,
  type ApprovalResponse,
  type BridgeMessage,
  type Params,
  type RpcId,
  type RpcRequest,
  type WorkspaceConfig,
} from '../../../shared/contracts';
import type { AgentData, RpcResults } from '../types';
import { createBridgeError } from '../../../shared/bridge-errors';

interface TransportState {
  ws: WebSocket | null;
  events: EventSource | null;
  transport: 'connecting' | 'ws' | 'sse';
  wsFallbackTimer?: ReturnType<typeof setTimeout>;
  rpcId: number;
  pending: Map<RpcId, { resolve(value: unknown): void; reject(error: Error): void }>;
  connected: boolean;
}

export function createTransportState(): TransportState {
  return { ws: null, events: null, transport: 'connecting', rpcId: 1, pending: new Map(), connected: false };
}

export async function fetchWorkspaceConfig(): Promise<WorkspaceConfig> {
  const initial = globalThis.__codexInitialConfig;
  globalThis.__codexInitialConfig = undefined;
  if (initial) {
    const config = await initial;
    if (config) return config;
  }
  const response = await fetch(bridgePaths.config, { cache: 'no-store' });
  if (!response.ok) throw new Error('Cannot load workspace configuration');
  return response.json();
}

function transportSwitchError() {
  return Object.assign(new Error('Bridge transport changed'), { silentTransportSwitch: true });
}

interface Callbacks {
  onStatus(status: 'connected' | 'connecting' | 'disconnected'): void;
  onNotification(method: string, params: Params): void;
  onServerRequest(message: AgentEvent): void;
  activeThreadId?(): string | null;
}

export function createTransport(state: TransportState, callbacks: Callbacks, timeoutMs = 65000) {
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retryDelay = 15000;
  let probe: WebSocket | null = null;
  let lastMessageAt = 0;
  let pingAt = 0;
  let latency = 0;
  let eventCursor = '';
  let subscribed: string | null | undefined;
  let sseClientId = '';
  let sseRevision = 0;
  let pendingSubscription: Promise<void> | undefined;
  let suspended = false;
  let otherTabSeenAt = 0;
  let inFlightPosts = 0;
  let shareTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  function syncSubscription() {
    if (closed) return;
    if (!callbacks.activeThreadId) return;
    const threadId = globalThis.document?.hidden ? null : callbacks.activeThreadId();
    if (threadId === subscribed) return pendingSubscription;
    if (state.transport === 'sse' && sseClientId) {
      const revision = ++sseRevision;
      const clientId = sseClientId;
      subscribed = threadId;
      const current = fetch('/api/events/subscription', {
        method: 'POST', headers: { 'content-type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ clientId, threadId, revision }), signal: AbortSignal.timeout(8000),
      }).then(response => {
        if (!response.ok && sseRevision === revision) subscribed = undefined;
      }).catch(() => { if (sseRevision === revision) subscribed = undefined; }).finally(() => {
        if (pendingSubscription === current) pendingSubscription = undefined;
      });
      pendingSubscription = current;
      return current;
    }
    if (state.ws?.readyState !== WebSocket.OPEN) return;
    try {
      state.ws.send(JSON.stringify({ type: 'subscribe', threadId }));
      subscribed = threadId;
    } catch {}
  }
  async function postBridge(path: string, payload: object): Promise<BridgeMessage> {
    inFlightPosts++;
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await response.json();
      if (!response.ok) throw Object.assign(createBridgeError(data.error || 'Codex bridge request failed', data.code), { status: response.status });
      return data;
    } finally { inFlightPosts--; }
  }

  function handle(message: BridgeMessage) {
    if (message.eventCursor) {
      const [epoch, sequence] = message.eventCursor.split(':');
      const [previousEpoch, previousSequence] = eventCursor.split(':');
      if (message.type !== 'bridge/status' && epoch === previousEpoch && Number(sequence) <= Number(previousSequence)) return;
      if (epoch !== previousEpoch || Number(sequence) > Number(previousSequence)) eventCursor = message.eventCursor;
    }
    if (message.type === 'pong' && pingAt) {
      const sample = Math.max(0, performance.now() - pingAt);
      latency = latency ? latency * .7 + sample * .3 : sample;
      pingAt = 0;
    }
    if (message.type === 'ack' && message.id !== undefined) state.pending.get(message.id)?.resolve(undefined);
    if (message.type === 'bridge/status') callbacks.onStatus(message.status);
    if ((message.type === 'rpc/result' || message.type === 'rpc/error') && message.id !== undefined) {
      const pending = state.pending.get(message.id);
      if (message.type === 'rpc/result') pending?.resolve(message.result);
      else pending?.reject(createBridgeError(message.error, message.code));
    }
    if (message.type === 'codex/notification')
      callbacks.onNotification(message.payload.method, message.payload.params || {});
    if (message.type === 'codex/request') callbacks.onServerRequest(message.payload);
  }

  function fallbackToSse(ws?: WebSocket) {
    if (closed || state.transport === 'sse' || (ws && state.ws !== ws)) return;
    clearTimeout(state.wsFallbackTimer);
    clearInterval(heartbeat);
    for (const pending of state.pending.values()) pending.reject(transportSwitchError());
    state.pending.clear();
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {}
    }
    state.ws = null;
    subscribed = undefined;
    state.transport = 'sse';
    callbacks.onStatus('connecting');
    sseClientId = callbacks.activeThreadId ? Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('') : '';
    const query = new URLSearchParams();
    if (sseClientId) query.set('clientId', sseClientId);
    if (eventCursor) query.set('resumeAfter', eventCursor);
    const threadId = callbacks.activeThreadId?.();
    if (threadId) query.set('threadId', threadId);
    const events = new EventSource(bridgePaths.events + (query.size ? '?' + query : ''));
    state.events = events;
    events.onmessage = (event) => {
      if (state.events !== events) return;
      try {
        const message = JSON.parse(event.data);
        if (message.type === 'bridge/status') subscribed = undefined;
        syncSubscription();
        handle(message);
      } catch {}
    };
    events.onerror = () => {
      if (state.events === events) callbacks.onStatus('connecting');
    };
    scheduleRetry();
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    if (closed || state.transport !== 'sse') return;
    if (globalThis.document?.hidden) return;
    retryTimer = setTimeout(() => openSocket(true), retryDelay);
    retryDelay = Math.min(retryDelay * 2, 120000);
  }

  function startHeartbeat(ws: WebSocket) {
    clearInterval(heartbeat);
    lastMessageAt = Date.now();
    heartbeat = setInterval(() => {
      if (state.ws !== ws) return;
      if (ws.readyState !== WebSocket.OPEN || Date.now() - lastMessageAt > 45000) {
        fallbackToSse(ws);
        return;
      }
      try { pingAt = performance.now(); ws.send(JSON.stringify({ type: 'ping' })); }
      catch { fallbackToSse(ws); }
    }, 15000);
  }

  function openSocket(retrying = false) {
    if (closed || suspended) return;
    if (retrying ? state.transport !== 'sse' || probe : state.transport === 'sse' || state.ws) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try {
      const query = new URLSearchParams();
      if (eventCursor) query.set('resumeAfter', eventCursor);
      const threadId = callbacks.activeThreadId?.();
      if (threadId) query.set('threadId', threadId);
      ws = new WebSocket(proto + '//' + location.host + bridgePaths.ws + (query.size ? '?' + query : ''));
    } catch {
      if (retrying) scheduleRetry();
      else fallbackToSse();
      return;
    }
    if (retrying) probe = ws;
    else {
      state.transport = 'ws';
      state.ws = ws;
    }
    let connected = false;
    const recovered: BridgeMessage[] = [];
    const fallback = () => {
      clearTimeout(timer);
      if (state.ws === ws) fallbackToSse(ws);
      else if (probe === ws) {
        probe = null;
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        try { ws.close(); } catch {}
        scheduleRetry();
      }
    };
    const timer = setTimeout(fallback, 8000);
    if (!retrying) state.wsFallbackTimer = timer;
    ws.onopen = () => {
      if (state.ws === ws) callbacks.onStatus('connecting');
    };
    ws.onmessage = (event) => {
      if (state.ws !== ws && probe !== ws) return;
      let message: BridgeMessage;
      try {
        message = JSON.parse(event.data);
      } catch {
        fallback();
        return;
      }
      if (!connected) {
        if (message.type !== 'bridge/status' && message.eventCursor) {
          recovered.push(message);
          return;
        }
        if (retrying) {
          if (message.type !== 'bridge/status' || message.status !== 'connected') return;
          probe = null;
          state.events?.close();
          state.events = null;
          subscribed = undefined;
          sseRevision++;
          sseClientId = '';
          pendingSubscription = undefined;
          state.transport = 'ws';
          state.ws = ws;
          callbacks.onStatus('connecting');
        }
        connected = true;
        retryDelay = 15000;
        clearTimeout(timer);
        startHeartbeat(ws);
        for (const event of recovered) handle(event);
        recovered.length = 0;
      }
      lastMessageAt = Date.now();
      syncSubscription();
      handle(message);
    };
    ws.onerror = fallback;
    ws.onclose = fallback;
  }
  function connect() { openSocket(); }

  // A visible connected tab can cover instance-level notifications. An idle
  // hidden tab releases its own transport until it is needed again.
  const channel = globalThis.window && typeof BroadcastChannel !== 'undefined' && callbacks.activeThreadId
    ? new BroadcastChannel('ai-workbench-codex-connection') : null;
  function wake() {
    if (closed || !suspended) return;
    suspended = false;
    connect();
  }
  function shareConnection() {
    if (closed || !channel) return;
    if (!document.hidden) {
      wake();
      if (state.connected) channel.postMessage('visible-connected');
      return;
    }
    if (Date.now() - otherTabSeenAt > 15000 || callbacks.activeThreadId?.()) { wake(); return; }
    if (suspended || !state.connected || state.pending.size || inFlightPosts || pendingSubscription) return;
    suspended = true;
    clearTimeout(retryTimer);
    clearTimeout(state.wsFallbackTimer);
    clearInterval(heartbeat);
    for (const socket of [state.ws, probe]) if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
    }
    probe = state.ws = null;
    state.events?.close();
    state.events = null;
    state.transport = 'connecting';
    subscribed = undefined;
    sseRevision++;
    sseClientId = '';
    pendingSubscription = undefined;
    callbacks.onStatus('connecting');
  }
  if (channel) {
    channel.onmessage = event => {
      if (event.data !== 'visible-connected') return;
      otherTabSeenAt = Date.now();
      shareConnection();
    };
    shareTimer = setInterval(shareConnection, 5000);
  }

  function handleOnline() {
    if (closed) return;
    if (state.transport === 'sse') {
      clearTimeout(retryTimer);
      retryDelay = 15000;
      openSocket(true);
    } else if (state.ws && (state.ws.readyState !== WebSocket.OPEN || Date.now() - lastMessageAt > 15000)) {
      fallbackToSse(state.ws);
      clearTimeout(retryTimer);
      openSocket(true);
    } else if (!state.ws) connect();
  }
  function handleVisibilityChange() {
    if (closed) return;
    if (!document.hidden) wake();
    syncSubscription();
    shareConnection();
    if (!document.hidden && state.transport === 'sse') {
      clearTimeout(retryTimer);
      openSocket(true);
    }
  }
  globalThis.window?.addEventListener('online', handleOnline);
  globalThis.document?.addEventListener('visibilitychange', handleVisibilityChange);

  function close() {
    if (closed) return;
    closed = true;
    suspended = true;
    clearTimeout(retryTimer);
    clearTimeout(state.wsFallbackTimer);
    clearInterval(heartbeat);
    clearInterval(shareTimer);
    globalThis.window?.removeEventListener('online', handleOnline);
    globalThis.document?.removeEventListener('visibilitychange', handleVisibilityChange);
    for (const pending of state.pending.values()) pending.reject(transportSwitchError());
    state.pending.clear();
    for (const socket of [state.ws, probe]) {
      if (!socket) continue;
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(); } catch {}
    }
    state.ws = null;
    probe = null;
    state.events?.close();
    state.events = null;
    channel?.close();
  }
  globalThis.window?.addEventListener('pagehide', close, { once: true });

  function rpc<M extends keyof RpcResults>(method: M, params?: Params): Promise<RpcResults[M]>;
  function rpc<T = AgentData>(method: string, params?: Params): Promise<T>;
  async function rpc<T>(method: string, params: Params = {}): Promise<T> {
    const id = state.rpcId++;
    if (state.transport === 'sse') {
      await syncSubscription();
      const message = await postBridge(bridgePaths.rpc, { id, method, params });
      if (message.type === 'rpc/error') throw createBridgeError(message.error, message.code);
      if (message.type !== 'rpc/result') throw createBridgeError('Codex bridge request failed');
      return message.result as T;
    }
    syncSubscription();
    return sendAndWait<T>({ type: 'rpc', id, method, params }, method, timeoutMs);
  }

  function sendAndWait<T>(
    message: RpcRequest | (ApprovalResponse & { id: number }),
    method: string,
    timeout: number,
  ) {
    const ws = state.ws;
    if (ws?.readyState !== WebSocket.OPEN) throw transportSwitchError();
    const id = message.id!;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.get(id)?.reject(new Error('Bridge request timed out: ' + method));
      }, timeout);
      function cleanup() {
        clearTimeout(timer);
        state.pending.delete(id);
      }
      state.pending.set(id, {
        resolve(value) {
          cleanup();
          resolve(value as T);
        },
        reject(error) {
          cleanup();
          reject(error);
        },
      });
      // A write may already have reached Codex. Never replay it on a new connection.
      try {
        ws.send(JSON.stringify(message));
      } catch {
        fallbackToSse(ws);
      }
    });
  }

  async function respondToCodex(requestId: number, result?: unknown, error?: unknown) {
    if (state.transport === 'sse') return postBridge(bridgePaths.respond, { requestId, result, error });
    const ws = state.ws;
    if (ws?.readyState !== WebSocket.OPEN) throw transportSwitchError();
    const message: ApprovalResponse = error
      ? { type: 'codex/error', requestId, error }
      : { type: 'codex/response', requestId, result };
    return sendAndWait<void>({ ...message, id: state.rpcId++ }, 'approval', Math.min(timeoutMs, 15000));
  }
  return { connect, close, rpc, respondToCodex, syncSubscription, connectionLatency: () => latency };
}
