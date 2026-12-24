import { waitForAppServer } from '../support/app-server.ts';
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import WebSocket from "ws";
import { allocateTestPort, fixtureEnvironment, removeTestDirectory } from '../e2e/browser-runtime.mjs';
import { verifyFixtureModel } from '../e2e/verified-model-fixture.mjs';

const ROOT = join(import.meta.dir, "../..");
let port = 0;
let proc: Subprocess;
let ws: WebSocket;
let stateDir: string;
let project: string;
let model: string;
let fixture: Promise<unknown> | undefined;
const fixtureDone = Promise.withResolvers<void>();
let seq = 1;
const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
const notifications: any[] = [];
const authorization = `Basic ${Buffer.from("codex:integration-access-token").toString("base64")}`;

function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, timeout = 20_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = async () => {
      try {
        const result = await check();
        if (result !== undefined) return resolve(result);
        if (Date.now() - started > timeout) return reject(new Error("Timed out waiting for condition"));
        setTimeout(tick, 30);
      } catch (error) {
        if (Date.now() - started > timeout) return reject(error);
        setTimeout(tick, 30);
      }
    };
    tick();
  });
}

function rpc(method: string, params: any = {}) {
  const id = seq++;
  ws.send(JSON.stringify({ type: "rpc", id, method, params }));
  return new Promise<any>((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function rejectedWebSocketStatus() {
  const script = `
    const WebSocket = require('ws');
    const socket = new WebSocket('ws://127.0.0.1:${port}/ws', { headers: { host: 'codex.example.com', origin: 'http://codex.example.com' } });
    socket.on('unexpected-response', (_request, response) => { process.stdout.write(response.statusCode === 401 ? 'rejected' : String(response.statusCode)); process.exit(response.statusCode === 401 ? 0 : 5); });
    socket.on('open', () => process.exit(2));
    socket.on('error', error => { const message=String(error); if(/socket hang up|401/.test(message)){process.stdout.write('rejected');process.exit(0)} process.stderr.write(message); process.exit(3); });
    setTimeout(() => process.exit(4), 5000);
  `;
  const child = Bun.spawn(["node", "-e", script], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  const error = await new Response(child.stderr).text();
  const code = await child.exited;
  if (code !== 0) throw new Error(`WebSocket rejection probe failed (${code}): ${error}`);
  return output.trim();
}

beforeAll(async () => {
  port = await allocateTestPort();
  stateDir = mkdtempSync(join(tmpdir(), 'workbench-integration-'));
  project = join(stateDir, 'project');
  mkdirSync(project);
  proc = spawn({
    cmd: [process.execPath, "run", "server/index.ts"],
    cwd: ROOT,
    env: { ...fixtureEnvironment(stateDir), PORT: String(port), HOST: "127.0.0.1", AI_WORKBENCH_ACCESS_TOKEN: "integration-access-token",
      AI_WORKBENCH_HEALTH_TOKEN: "integration-health-token",
      AI_WORKBENCH_PROJECT_DIR: project },
    stdout: "pipe",
    stderr: "pipe",
  });
  const startup = new Response(proc.stderr as ReadableStream).text();
  await waitForAppServer(proc, `http://127.0.0.1:${port}`, authorization);
  const fixtureReady = Promise.withResolvers<void>();
  fixture = verifyFixtureModel(`http://127.0.0.1:${port}`, async selected => {
    model = selected;
    fixtureReady.resolve();
    await fixtureDone.promise;
  });
  void fixture.catch(fixtureReady.reject);
  await fixtureReady.promise;
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization } });
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === "rpc/result" || msg.type === "rpc/error") {
      const item = pending.get(msg.id);
      if (!item) return;
      pending.delete(msg.id);
      msg.type === "rpc/result" ? item.resolve(msg.result) : item.reject(new Error(msg.error));
    } else if (msg.type === "codex/notification") notifications.push(msg.payload);
  });
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  void startup.then(stderr => { if (stderr) console.error(stderr.slice(-2000)); });
}, 120_000);

afterAll(async () => {
  ws?.terminate();
  fixtureDone.resolve();
  await fixture?.catch(() => {});
  if (!proc) return;
  if (process.platform === 'win32' && proc.exitCode === null) {
    await Bun.spawn(['taskkill.exe', '/PID', String(proc.pid), '/T', '/F'], {stdout:'ignore',stderr:'ignore'}).exited;
  } else if (proc.exitCode === null) proc.kill("SIGTERM");
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 7000)),
  ]);
  if (!exited) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
  if (stateDir) await removeTestDirectory(stateDir);
});

describe("AI Workbench app-server bridge", () => {
  test("requires authentication when a reverse proxy supplies a non-localhost host", async () => {
    const denied = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { host: "codex.example.com" } });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain("Basic");

    const allowed = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { host: "codex.example.com", authorization, origin: "http://codex.example.com" },
    });
    expect(allowed.status).toBe(200);

    const healthDenied = await fetch(`http://127.0.0.1:${port}/api/healthz`, {
      headers: { host: "codex.example.com", origin: "http://codex.example.com" },
    });
    expect(healthDenied.status).toBe(401);
    const healthAllowed = await fetch(`http://127.0.0.1:${port}/api/healthz`, {
      headers: { host: "codex.example.com", authorization: "Bearer integration-health-token" },
    });
    expect(healthAllowed.status).toBe(200);
    expect((await healthAllowed.json()).ok).toBe(true);

    expect(await rejectedWebSocketStatus()).toBe("rejected");

    const authenticatedUpgrade = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { host: "codex.example.com", origin: "http://codex.example.com", authorization },
    });
    await new Promise<void>((resolve, reject) => {
      authenticatedUpgrade.once("open", resolve);
      authenticatedUpgrade.once("error", reject);
    });
    authenticatedUpgrade.close();
  }, 15_000);

  test("loads models and threads from the real Codex app-server", async () => {
    const seed = await rpc('thread/start', { cwd: project, model, approvalPolicy:'never', sandbox:'read-only' });
    const seeded = await rpc('turn/start', { threadId: seed.thread.id, model, input: [{type:'text', text:'Seed integration history'}] });
    await waitFor(() => notifications.find(n => n.method === 'turn/completed' && n.params.turn.id === seeded.turn.id));
    const [models, threads] = await Promise.all([
      rpc("model/list", { limit: 5 }),
      rpc("thread/list", { limit: 3, sortKey: "recency_at", sortDirection: "desc" }),
    ]);
    expect(models.data.length).toBeGreaterThan(0);
    expect(models.data[0].model).toBeString();
    expect(threads.data.some((thread: {id: string}) => thread.id === seed.thread.id)).toBe(true);
    expect(seed.thread.id).toBeString();
    const live = await rpc("host/thread/live", { threadId: seed.thread.id });
    expect(live.active).toBeBoolean();
    expect(live.turn === null || live.turn?.status === "inProgress").toBe(true);
  });

  test("blocks filesystem and configuration RPC methods from browser clients", async () => {
    const probe = join(stateDir, `security-rpc-probe-${process.pid}.txt`);
    const writeProbe = join(stateDir, `security-rpc-write-probe-${process.pid}.txt`);
    writeFileSync(probe, "harmless probe\n");
    try {
      await expect(rpc("fs/readFile", { path: probe })).rejects.toThrow(/not available|not allowed/i);
      await expect(rpc("fs/writeFile", { path: writeProbe, dataBase64: Buffer.from("blocked").toString("base64") })).rejects.toThrow(/not available|not allowed/i);
      await expect(rpc("config/read", {})).rejects.toThrow(/not available|not allowed/i);
      expect(Bun.file(writeProbe).size).toBe(0);
    } finally {
      rmSync(probe, { force: true });
      rmSync(writeProbe, { force: true });
    }
  });

  test("does not serve public-directory symbolic links", async () => {
    const directory = mkdtempSync(join(ROOT, ".security-static-target-"));
    const target = join(directory, "probe.txt");
    const name = `security-static-probe-${process.pid}`;
    const link = join(ROOT, "public", name);
    const regularName = `security-static-regular-${process.pid}`;
    const regular = join(ROOT, "public", regularName);
    try {
      writeFileSync(target, "harmless probe\n");
      let path = name;
      try {
        symlinkSync(target, link);
      } catch (error) {
        // Windows without developer mode can still link a directory outside public.
        if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        symlinkSync(directory, link, "junction");
        path += "/probe.txt";
      }
      writeFileSync(regular, "harmless probe\n");
      const response = await fetch(`http://127.0.0.1:${port}/${path}`, { headers: { authorization } });
      expect(response.status).toBe(404);
      const regularResponse = await fetch(`http://127.0.0.1:${port}/${regularName}`, { headers: { authorization } });
      expect(regularResponse.status).toBe(404);
    } finally {
      rmSync(link, { force: true });
      rmSync(regular, { force: true });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("streams a harmless real turn to completion", async () => {
    const started = await rpc("thread/start", {
      cwd: project,
      model,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: false,
      sessionStartSource: "startup",
    });
    const threadId = started.thread.id;
    const turn = await rpc("turn/start", {
      threadId,
      input: [{ type: "text", text: "Reply with exactly OK and do not use tools." }],
      model,
      approvalPolicy: "never",
    });
    const turnId = turn.turn.id;
    const completed = await waitFor(() => notifications.find((n) => n.method === "turn/completed" && n.params.threadId === threadId && n.params.turn.id === turnId), 60_000);
    const deltas = notifications.filter((n) => n.method === "item/agentMessage/delta" && n.params.threadId === threadId && n.params.turnId === turnId).map((n) => n.params.delta).join("");
    const read = await rpc("thread/read", { threadId, includeTurns: true });
    const transcript = (read.thread?.turns ?? []).flatMap((entry: any) => entry.items ?? [])
      .filter((item: any) => item.type === "agentMessage")
      .map((item: any) => item.text ?? "")
      .join("\n");
    if (completed.params.turn.status !== "completed") throw new Error(`Real turn failed: ${JSON.stringify({ status: completed.params.turn.status, error: completed.params.turn.error || completed.params.turn.failure || null })}`);
    expect(completed.params.turn.status).toBe("completed");
    expect(transcript || deltas).toContain("OK");
  }, 70_000);
});
