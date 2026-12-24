import { isRecord, type Params } from "../../shared/contracts";
import { resourceLimits } from "../workbench/resource-limits";

// App Server extensions have version-specific result shapes. Narrow at the call site.
export type CodexRequest = <T = any>(method: string, params?: Params) => Promise<T>;
type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  message: Params;
};

export function createRpc(send: (message: Params) => void, timeoutMs = 30_000,
  concurrent = resourceLimits.rpcConcurrent, queueLimit = resourceLimits.rpcQueue) {
  let sequence = 1;
  const pending = new Map<number, Pending>();
  const queue = new Map<number, Pending>();
  const priority = new Map<number, Pending>();
  const stops = new Map<number, Pending>();
  let overloaded = 0;
  let timedOut = 0;

  function take(id: number) {
    const entry = pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(id);
    }
    return entry;
  }

  function drain() {
    while ((stops.size && pending.size < concurrent + 2) || (priority.size && pending.size < concurrent + 1) || (queue.size && pending.size < concurrent)) {
      const next = stops.size ? stops : priority.size ? priority : queue;
      const [id, entry] = next.entries().next().value!;
      next.delete(id);
      pending.set(id, entry);
      try { send(entry.message); }
      catch (error) { take(id)?.reject(error instanceof Error ? error : new Error(String(error))); }
    }
  }

  function request<T = any>(method: string, params: Params = {}): Promise<T> {
    const stopping = method === "turn/interrupt";
    const urgent = ["turn/start", "turn/steer", "thread/start", "thread/resume", "thread/queue/add", "thread/queue/update"].includes(method);
    const waiting = stopping ? stops : urgent ? priority : queue;
    const capacity = concurrent + (stopping ? 2 : urgent ? 1 : 0);
    if (waiting.size >= (stopping || urgent ? 8 : queueLimit) && pending.size >= capacity) {
      overloaded++;
      return Promise.reject(new Error("Codex request queue is full. Please retry."));
    }
    const id = sequence++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const queued = waiting.get(id);
        waiting.delete(id);
        timedOut++;
        const entry = queued ?? take(id);
        entry?.reject(new Error(queued ? "Codex request was not sent before the queue timeout: " + method : "Codex request timed out: " + method));
        drain();
      }, timeoutMs);
      waiting.set(id, { resolve: (value) => resolve(value as T), reject, timer, message: { id, method, params } });
      drain();
    });
  }

  function receive(message: Params) {
    if (message.id === undefined || !("result" in message || "error" in message)) return false;
    const entry = take(Number(message.id));
    if (!entry) return true; // Late reply after timeout or disconnect.
    const error = message.error;
    if (error) {
      const reason = isRecord(error) && typeof error.message === "string" ? error.message : JSON.stringify(error);
      entry.reject(new Error(reason));
    } else entry.resolve(message.result);
    drain();
    return true;
  }

  function close(reason: string) {
    for (const entry of [...queue.values(), ...priority.values(), ...stops.values()]) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    queue.clear();
    priority.clear();
    stops.clear();
    for (const id of pending.keys()) take(id)?.reject(new Error(reason));
  }
  return { request, receive, close, metrics: () => ({
    rpcPending: pending.size, rpcQueued: queue.size + priority.size + stops.size, rpcOverloaded: overloaded, rpcTimeouts: timedOut,
  }) };
}
