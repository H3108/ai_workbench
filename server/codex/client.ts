import {logFailure,restartDelay} from "../diagnostics";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { isRecord, type AgentEvent, type Params } from "../../shared/contracts";
import { createRpc } from "./rpc";

type Options = {
  directory: string;
  codexHome: string;
  onReady(info: Params): void;
  onEvent(message: AgentEvent): void;
  onDisconnect(code: number | null, signal: NodeJS.Signals | null): void;
};

export function createCodexClient(options: Options) {
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: options.codexHome };
  for (const key of [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "CODEX_AUTH_PATH",
    "CODEX_WEBUI_PASSWORD",
    "CODEX_WEBUI_ACCESS_TOKEN",
    "AI_WORKBENCH_PASSWORD",
    "AI_WORKBENCH_ACCESS_TOKEN",
  ]) {
    delete env[key];
  }
  let current: ChildProcessWithoutNullStreams | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failures = 0;
  let restarts = 0;
  let stderrChunks = 0;
  let ready = false;

  function send(message: Params) {
    if (stopped) throw new Error("AI Workbench is shutting down");
    if (!current || !current.stdin.writable) throw new Error("Codex app-server is unavailable");
    const body = JSON.stringify(message) + "\n";
    const approval = message.id !== undefined && ("result" in message || "error" in message);
    const limit = 4 * 1024 * 1024 + (approval || message.method === "turn/interrupt" ? 256 * 1024 : 0);
    if (current.stdin.writableLength + Buffer.byteLength(body) > limit)
      throw new Error("Codex request buffer is full. Please retry.");
    current.stdin.write(body);
  }
  const rpc = createRpc(send);

  function terminate(signal: NodeJS.Signals) {
    if (!current || current.exitCode !== null) return;
    if (process.platform !== "win32" && current.pid) {
      try {
        process.kill(-current.pid, signal);
        return;
      } catch {
        /* The child may already have exited. */
      }
    }
    current.kill(signal);
  }

  function start() {
    if (stopped || current) return;
    clearTimeout(restartTimer);
    const child = spawn("codex", ["app-server", "--stdio"], {
      cwd: options.directory,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    current = child;
    const started = performance.now();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (current !== child || stopped || !line.trim()) return;
      try {
        const message: unknown = JSON.parse(line);
        if (!isRecord(message) || rpc.receive(message) || typeof message.method !== "string") return;
        if (message.id !== undefined && typeof message.id !== "number") return;
        options.onEvent({
          method: message.method,
          id: message.id,
          params: isRecord(message.params) ? message.params : undefined,
        });
      } catch {
        console.warn("[workbench] Could not handle an App Server message");
      }
    });
    // Agent stderr may contain full prompts, URLs and credentials.
    child.stderr.on("data", () => { stderrChunks++; });
    function disconnect(code: number | null, signal: NodeJS.Signals | null) {
      if (current !== child) return;
      current = null;
      ready = false;
      lines.close();
      rpc.close("Codex app-server exited");
      options.onDisconnect(code, signal);
      if (!stopped) {
        if(performance.now()-started>=60000)failures=0;
        const delay=restartDelay(failures++);
        restarts++;
        console.warn(JSON.stringify({event:"codex.restart",code,signal,delayMs:delay,restarts}));
        restartTimer=setTimeout(start,delay);
      }
    }
    child.once("exit", disconnect);
    child.once("error", (error) => {
      logFailure("codex.spawn",error);
      disconnect(null, null);
    });
    child.stdin.on("error", () => {
      if (current === child) terminate("SIGTERM");
    });
    void rpc
      .request<Params>("initialize", {
        clientInfo: { name: "ai-workbench", title: "AI Workbench", version: "0.2.0" },
        capabilities: { experimentalApi: true },
      })
      .then((info) => {
        if (current !== child || stopped) return;
        send({ method: "initialized", params: {} });
        ready = true;
        options.onReady(info);
      })
      .catch((error) => {
        if (current !== child || stopped) return;
        logFailure("codex.initialize",error);
        terminate("SIGTERM");
      });
  }

  function stop(force = false) {
    stopped = true;
    ready = false;
    clearTimeout(restartTimer);
    rpc.close("AI Workbench is shutting down");
    terminate(force ? "SIGKILL" : "SIGTERM");
  }

  return { start, stop, send, metrics:()=>({codexReady:ready,codexRestarts:restarts,codexStderrChunks:stderrChunks,...rpc.metrics(), appServerPid: current?.pid ?? null}), request: rpc.request, connected: () => ready, running: () => current !== null };
}
