import type { Server, IncomingMessage, ServerResponse } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { bridgePaths, isRecord, type BridgeMessage, type BridgeEvent } from "../../shared/contracts";
import { rpcErrorPayload } from "../../shared/bridge-errors";
import type { createAuth } from "../auth/routes";
import type { createWorkspaces } from "../workspace/workspaces";
import { createTerminalSessions } from "../terminal/terminal-sessions";
import { readJsonBody, sendJson } from "./http";
import { createEventReplay } from "./event-replay";

export { sendTerminalOutput } from "../terminal/terminal-sessions";

export function createRealtime(
  auth: ReturnType<typeof createAuth>,
  workspaces: ReturnType<typeof createWorkspaces>,
  connected: () => boolean,
  dispatchBrowserMessage: (message: unknown) => Promise<BridgeMessage>,
) {
  const { authorized, watchAccountSession } = auth;
  const clients = new Set<WebSocket>();
  const sseClients = new Set<ServerResponse>();
  const subscriptions = new WeakMap<WebSocket, string | null>();
  const sseSubscriptions = new Map<ServerResponse, { id: string; owner: string; threadId: string | null; revision: number }>();
  const terminalSessions = createTerminalSessions(auth, workspaces);
  let realtimeBytes = 0, filteredEvents = 0;
  const replay = createEventReplay();
  function broadcast(data: BridgeEvent) {
    const eventCursor = replay.record(data);
    const text = JSON.stringify(eventCursor ? { ...data, eventCursor } : data);
    const params = data.type === "codex/notification" ? data.payload.params : undefined;
    const threadId = typeof params?.threadId === "string" ? params.threadId : null;
    const method = data.type === "codex/notification" ? data.payload.method : "";
    const detailed = method.startsWith("item/") || method === "turn/diff/updated" || method === "turn/plan/updated";
    let summary: string | undefined;
    function subscribedText(subscription: string | null | undefined) {
      if (!threadId || subscription === undefined || subscription === threadId) return text;
      if (detailed) { filteredEvents++; return null; }
      if (method === "turn/completed" && isRecord(params?.turn) && data.type === "codex/notification") {
        if (!summary) {
          const { items: _items, ...turn } = params.turn;
          summary = JSON.stringify({ ...data, eventCursor, payload: { ...data.payload, params: { ...params, turn } } });
        }
        return summary;
      }
      return text;
    }
    for (const client of clients)
      if (client.readyState === WebSocket.OPEN) {
        const payload = subscribedText(subscriptions.get(client));
        if (payload === null) continue;
        if (client.bufferedAmount > 8 * 1024 * 1024) client.terminate();
        else {
          client.send(payload);
          realtimeBytes += Buffer.byteLength(payload);
        }
      }
    for (const client of sseClients)
      if (!client.writableEnded) {
        const subscription = sseSubscriptions.get(client);
        const payload = subscribedText(subscription ? subscription.threadId : undefined);
        if (payload === null) continue;
        if (client.writableLength > 8 * 1024 * 1024) client.destroy();
        else {
          client.write(`${eventCursor ? `id: ${eventCursor}\n` : ''}data: ${payload}\n\n`);
          realtimeBytes += Buffer.byteLength(payload) + 8;
        }
      }
  }
  async function handleClient(client: WebSocket, message: unknown) {
    if (isRecord(message) && message.type === "subscribe" &&
      (message.threadId === null || typeof message.threadId === "string" && /^[\w-]{1,128}$/.test(message.threadId))) {
      subscriptions.set(client, message.threadId);
      return;
    }
    try {
      const reply = await dispatchBrowserMessage(message);
      const id = isRecord(message) ? message.id : undefined;
      if (reply.type === "ack" && (typeof id === "string" || typeof id === "number")) reply.id = id;
      client.send(JSON.stringify(reply));
    } catch (error) {
      const id = isRecord(message) ? message.id : undefined;
      client.send(
        JSON.stringify(rpcErrorPayload(typeof id === "string" || typeof id === "number" ? id : undefined, error)),
      );
    }
  }

  function events(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json; charset=utf-8", allow: "GET" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.flushHeaders?.();
    res.write("retry: 1000\n\n");
    sseClients.add(res);
    const query = new URL(req.url || "/", "http://localhost").searchParams;
    const clientId = query.get("clientId");
    const requestedThread = query.get("threadId");
    const initialThreadId = requestedThread && /^[\w-]{1,128}$/.test(requestedThread) ? requestedThread : null;
    if (clientId && /^[a-f0-9]{32}$/.test(clientId))
      sseSubscriptions.set(res, { id: clientId, owner: auth.sessionOwner(req), threadId: initialThreadId, revision: -1 });
    const lastEventId = req.headers['last-event-id'];
    for (const text of replay.after(typeof lastEventId === 'string' ? lastEventId : query.get('resumeAfter'), query.get('threadId'))) res.write(`data: ${text}\n\n`);
    res.write(`id: ${replay.cursor()}\ndata: ${JSON.stringify({ type: "bridge/status", status: connected() ? "connected" : "connecting", eventCursor: replay.cursor() })}\n\n`);
    const unwatch = watchAccountSession(req, () => res.end());
    res.on("close", () => {
      sseClients.delete(res);
      sseSubscriptions.delete(res);
      unwatch();
    });
    return;
  }

  async function subscribeEvents(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" }, { allow: "POST" });
    const input = await readJsonBody(req, 2048).catch(() => null);
    if (!isRecord(input) || typeof input.clientId !== "string" || typeof input.revision !== "number" ||
        !Number.isSafeInteger(input.revision) || !(input.threadId === null || typeof input.threadId === "string" && /^[\w-]{1,128}$/.test(input.threadId)))
      return sendJson(res, 400, { error: "Invalid subscription" });
    const owner = auth.sessionOwner(req);
    let found = false;
    for (const subscription of sseSubscriptions.values()) {
      if (subscription.id !== input.clientId || subscription.owner !== owner) continue;
      found = true;
      if (input.revision >= subscription.revision) {
        subscription.threadId = input.threadId;
        subscription.revision = input.revision;
      }
    }
    return sendJson(res, found ? 200 : 404, { ok: found });
  }

  const sseKeepalive = setInterval(() => {
    for (const client of sseClients)
      if (!client.writableEnded) {
        if (client.writableLength > 8 * 1024 * 1024) client.destroy();
        else client.write(": keepalive\n\n");
      }
  }, 25_000);
  sseKeepalive.unref();

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: {
    threshold: 1024,
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    concurrencyLimit: 2,
  } });
  const terminalWss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
  const waitingForPong = new WeakMap<WebSocket, number>();
  let wsConnections = 0, wsHeartbeatTimeouts = 0, wsRttMs: number | null = null, wsRttAt = 0;
  const heartbeat = setInterval(() => {
    for (const client of [...wss.clients, ...terminalWss.clients]) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (waitingForPong.has(client)) {
        wsHeartbeatTimeouts++;
        client.terminate();
        continue;
      }
      waitingForPong.set(client, performance.now());
      client.ping();
    }
  }, 25000);
  heartbeat.unref();

  function attach(server: Server) {
    server.on("upgrade", (req, socket, head) => {
      let pathname = "";
      try {
        pathname = new URL(req.url || "/", "http://localhost").pathname;
      } catch {
        socket.destroy();
        return;
      }
      if ((pathname !== bridgePaths.ws && pathname !== "/terminal") || !authorized(req)) {
        const body = JSON.stringify({ error: "Authentication required" });
        socket.end(
          [
            "HTTP/1.1 401 Unauthorized",
            "Connection: close",
            'WWW-Authenticate: Basic realm="AI Workbench", charset="UTF-8"',
            "Content-Type: application/json; charset=utf-8",
            `Content-Length: ${Buffer.byteLength(body)}`,
            "X-Content-Type-Options: nosniff",
            "",
            body,
          ].join("\r\n"),
        );
        return;
      }
      const target = pathname === "/terminal" ? terminalWss : wss;
      target.handleUpgrade(req, socket, head, (client) => {
        client.on("pong", () => {
          const started = waitingForPong.get(client);
          waitingForPong.delete(client);
          if (started !== undefined && target === wss) {
            wsRttMs = Math.round(performance.now() - started);
            wsRttAt = Date.now();
          }
        });
        client.once(
          "close",
          watchAccountSession(req, () => client.terminate()),
        );
        target.emit("connection", client, req);
      });
    });
  }
  wss.on("connection", (client, req) => {
    wsConnections++;
    client.on("error", () => client.terminate());
    clients.add(client);
    const query = new URL(req.url || "/", "http://localhost").searchParams;
    const requestedThread = query.get("threadId");
    const initialThreadId = requestedThread && /^[\w-]{1,128}$/.test(requestedThread) ? requestedThread : null;
    subscriptions.set(client, initialThreadId);
    for (const text of replay.after(query.get('resumeAfter'), query.get('threadId'))) client.send(text);
    client.send(JSON.stringify({ type: "bridge/status", status: connected() ? "connected" : "connecting", eventCursor: replay.cursor() }));
    client.on("message", (raw) => {
      try {
        handleClient(client, JSON.parse(String(raw)));
      } catch (error) {
        client.send(JSON.stringify({ type: "rpc/error", error: String(error) }));
      }
    });
    client.on("close", () => {
      clients.delete(client);
      subscriptions.delete(client);
    });
  });
  terminalWss.on("connection", terminalSessions.attach);

  function close() {
    clearInterval(sseKeepalive);
    clearInterval(heartbeat);
    for (const client of clients) client.terminate();
    clients.clear();
    for (const client of sseClients) client.end();
    sseClients.clear();
    sseSubscriptions.clear();
    wss.close();
    terminalSessions.close();
    terminalWss.close();
  }
  function metrics() {
    return { webSockets: clients.size, eventStreams: sseClients.size, ...terminalSessions.metrics(),
      wsConnections, wsHeartbeatTimeouts,
      realtimeBytes, filteredEvents,
      wsRttMs: clients.size && Date.now() - wsRttAt < 60000 ? wsRttMs : null };
  }
  return { broadcast, attach, events, subscribeEvents, close, metrics };
}
