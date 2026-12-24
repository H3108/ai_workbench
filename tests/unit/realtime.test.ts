import { createServer } from "node:http";
import { afterEach, expect, test } from "bun:test";
import WebSocket from "ws";
import { createRealtime } from "../../server/web/realtime";
import type { createAuth } from "../../server/auth/routes";
import type { createWorkspaces } from "../../server/workspace/workspaces";

const auth = {
  authorized: () => true,
  sessionOwner: () => "owner",
  watchAccountSession: () => () => {},
} as unknown as ReturnType<typeof createAuth>;
const workspaces = {} as ReturnType<typeof createWorkspaces>;
const servers: { close(): void }[] = [];
const notification = (threadId: string, method = "item/completed") => ({
  type: "codex/notification" as const,
  payload: { method, params: { threadId, item: { id: "item", type: "agentMessage", text: "private" } } },
});

async function startRealtime() {
  let realtime: ReturnType<typeof createRealtime>;
  const server = createServer((req, res) => {
    if (new URL(req.url || "/", "http://localhost").pathname === "/events") return realtime.events(req, res);
    res.writeHead(404).end();
  });
  realtime = createRealtime(auth, workspaces, () => true, async () => ({ type: "ack" }));
  realtime.attach(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not start test server");
  servers.push({ close: () => { realtime.close(); server.close(); } });
  return { realtime, origin: `http://127.0.0.1:${address.port}` };
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

test("WebSocket thread subscriptions filter detailed events immediately", async () => {
  const { realtime, origin } = await startRealtime();
  const socket = new WebSocket(origin.replace("http", "ws") + "/ws?threadId=one");
  const messages: any[] = [];
  socket.on("message", raw => messages.push(JSON.parse(String(raw))));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  await new Promise(resolve => setTimeout(resolve, 20));
  realtime.broadcast(notification("two"));
  realtime.broadcast(notification("one"));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(messages.filter(message => message.type === "codex/notification").map(message => message.payload.params.threadId)).toEqual(["one"]);
  socket.close();
});

test("SSE thread subscriptions filter detailed events immediately", async () => {
  const { realtime, origin } = await startRealtime();
  const controller = new AbortController();
  const response = await fetch(`${origin}/events?clientId=${"a".repeat(32)}&threadId=one`, { signal: controller.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  let text = "";
  const reading = (async () => {
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) return;
        text += new TextDecoder().decode(next.value);
      }
    } catch {}
  })();
  await new Promise(resolve => setTimeout(resolve, 20));
  realtime.broadcast(notification("two"));
  realtime.broadcast(notification("one"));
  await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort();
  await reading;
  expect((text.match(/"threadId":"one"/g) || []).length).toBe(1);
  expect(text).not.toContain('"threadId":"two"');
});
