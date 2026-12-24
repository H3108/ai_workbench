import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket } from "ws";
import { createTerminalSession, normalizeTerminalResize, resolveTerminalCwd } from "./terminal-service";
import type { createAuth } from "../auth/routes";
import type { createWorkspaces } from "../workspace/workspaces";
import { logFailure } from "../diagnostics";
import { resourceLimits } from "../workbench/resource-limits";

const maxBuffered = 8 * 1024 * 1024;
const maxReplayChars = 256 * 1024;
const retentionMs = 120000;

export function sendTerminalOutput(
  client: Pick<WebSocket, "bufferedAmount" | "readyState" | "send" | "close">,
  data: string,
) {
  if (client.readyState !== WebSocket.OPEN) return;
  if (client.bufferedAmount + Buffer.byteLength(data) > maxBuffered) {
    client.close(1013, "Terminal output buffer full");
    return false;
  }
  client.send(data);
  return true;
}

type Session = {
  id: string;
  owner: string;
  requestedCwd: string;
  resumable: boolean;
  client: WebSocket | null;
  terminal: ReturnType<typeof createTerminalSession> | null;
  replay: string;
  offset: number;
  pending: string;
  flushTimer?: ReturnType<typeof setTimeout>;
  expiry?: ReturnType<typeof setTimeout>;
  unwatch: () => void;
  exited?: number;
};

export function createTerminalSessions(auth: ReturnType<typeof createAuth>, workspaces: ReturnType<typeof createWorkspaces>) {
  const sessions = new Map<string, Session>();
  let resumes = 0;

  function dispose(session: Session) {
    if (sessions.get(session.id) !== session) return;
    sessions.delete(session.id);
    clearTimeout(session.expiry);
    clearTimeout(session.flushTimer);
    session.unwatch();
    session.terminal?.kill();
    session.client?.close();
    session.client = null;
  }

  function flush(session: Session) {
    clearTimeout(session.flushTimer);
    session.flushTimer = undefined;
    const data = session.pending;
    session.pending = "";
    if (!data || sessions.get(session.id) !== session) return;
    session.offset += data.length;
    if (session.resumable) {
      session.replay = (session.replay + data).slice(-maxReplayChars);
      const first = session.replay.charCodeAt(0);
      if (first >= 0xdc00 && first <= 0xdfff) session.replay = session.replay.slice(1);
    }
    if (session.client) {
      const frame = session.resumable ? JSON.stringify({ type: "output", text: data, offset: session.offset }) : data;
      sendTerminalOutput(session.client, frame);
    }
  }

  function attach(client: WebSocket, req: IncomingMessage) {
    const url = new URL(req.url || "/terminal", "http://localhost");
    const requestedId = url.searchParams.get("session") || "";
    const resumable = /^[a-f0-9]{32}$/.test(requestedId);
    const id = resumable ? requestedId : randomUUID();
    const requestedCwd = url.searchParams.get("cwd") || "";
    const owner = auth.sessionOwner(req);
    let session = sessions.get(id);
    if (session && (session.owner !== owner || session.requestedCwd !== requestedCwd)) {
      client.close(1008, "Terminal session mismatch");
      return;
    }
    if (!session) {
      if (sessions.size >= resourceLimits.terminalSessions) {
        client.close(1013, "Terminal session limit");
        return;
      }
      try {
        const cwd = workspaces.fixedProject
          ? resolveTerminalCwd(requestedCwd, workspaces.roots, workspaces.defaultCwd)
          : !requestedCwd && !workspaces.defaultCwd
            ? workspaces.createTaskDirectory()
            : workspaces.directory(requestedCwd || undefined);
        const created: Session = { id, owner, requestedCwd, resumable, client: null, terminal: null,
          replay: "", offset: 0, pending: "", unwatch: () => {} };
        session = created;
        sessions.set(id, created);
        created.unwatch = auth.watchAccountSession(req, () => dispose(created));
        created.terminal = createTerminalSession({
          cwd, cols: 100, rows: 24,
          onData(data) {
            created.pending += data;
            if (created.pending.length >= 16384) flush(created);
            else created.flushTimer ??= setTimeout(() => flush(created), 8);
          },
          onExit(event) {
            if (sessions.get(id) !== created) return;
            flush(created);
            created.exited = event.exitCode;
            if (created.client) {
              const text = `\r\n[Process exited ${event.exitCode}]\r\n`;
              created.client.send(resumable ? JSON.stringify({ type: "exit", text }) : text);
              created.client.close(1000, "Terminal exited");
              dispose(created);
            }
          },
        });
      } catch (error) {
        if (session) dispose(session);
        logFailure("terminal.start", error);
        client.close(1011, "Terminal unavailable");
        return;
      }
    } else resumes++;
    const current = session;
    clearTimeout(current.expiry);
    current.client?.close(1000, "Terminal reattached");
    current.client = client;
    if (resumable) {
      const since = Number(url.searchParams.get("since") || 0);
      const oldest = current.offset - current.replay.length;
      const reset = !Number.isSafeInteger(since) || since > current.offset || since < oldest;
      if (reset) client.send(JSON.stringify({ type: "reset" }));
      const text = current.replay.slice(reset ? 0 : since - oldest);
      if (text) sendTerminalOutput(client, JSON.stringify({ type: "output", text, offset: current.offset }));
      if (current.exited !== undefined) {
        client.send(JSON.stringify({ type: "exit", text: `\r\n[Process exited ${current.exited}]\r\n` }));
        client.close(1000, "Terminal exited");
        dispose(current);
        return;
      }
    }
    client.on("message", (raw, binary) => {
      if (current.client !== client || !current.terminal || Array.isArray(raw) || raw.byteLength > 1_000_000) return;
      if (binary) current.terminal.write(Buffer.from(raw as Buffer).toString("utf8"));
      else {
        try {
          const message = JSON.parse(String(raw));
          if (message.type === "close") dispose(current);
          else {
            const resize = normalizeTerminalResize(message);
            if (resize) current.terminal.resize(resize.cols, resize.rows);
          }
        } catch {}
      }
    });
    client.on("close", () => {
      if (current.client !== client || sessions.get(id) !== current) return;
      current.client = null;
      if (!resumable) dispose(current);
      else {
        current.expiry = setTimeout(() => dispose(current), retentionMs);
        current.expiry.unref();
      }
    });
    client.on("error", () => client.close());
  }

  return { attach, close: () => { for (const session of sessions.values()) dispose(session); },
    metrics: () => ({ terminals: sessions.size, terminalResumes: resumes,
      detachedTerminals: [...sessions.values()].filter(session => !session.client).length }) };
}
