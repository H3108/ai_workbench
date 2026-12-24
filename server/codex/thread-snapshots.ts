import { relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { isRecord, isTaskTurn } from "../../shared/contracts";
import { turnStatus } from "../../shared/task-lifecycle";
import { resolveSafeRegularFile } from "../auth/server-security";
import type { createDiffRecorder } from "../review/recorder";
import { LiveSessionStore } from "./live-session-service";
import type { createThreadRegistry } from "./threads";
import type { CodexRequest } from "./rpc";
import { resourceLimits } from "../workbench/resource-limits";

export function createThreadSnapshots({
  request, threads, recorder, sessionsRoot,
}: {
  request: CodexRequest;
  threads: ReturnType<typeof createThreadRegistry>;
  recorder: ReturnType<typeof createDiffRecorder>;
  sessionsRoot: () => string;
}) {
  const liveSessions = new LiveSessionStore(resourceLimits.liveSessionEntries, resourceLimits.liveSessionBytes);
  type Snapshot = Awaited<ReturnType<typeof loadThreadSnapshot>>;
  const cached = new Map<string, { promise: Promise<Snapshot>; expires: number; bytes: number }>();
  const maxBytes = resourceLimits.snapshotBytes;
  let cachedBytes = 0;

  function invalidate(threadId: string) {
    const entry = cached.get(threadId);
    if (entry) cachedBytes -= entry.bytes;
    cached.delete(threadId);
  }

  async function readLiveThread(threadId: unknown) {
    if (typeof threadId !== "string" || !threadId) throw new Error("Invalid thread id");
    const path = threads.get(threadId)?.path ?? (await threads.read(threadId)).path;
    if (!path) return { active: false, turn: null, lastEventAt: null, plan: null };
    const codexSessionsRoot = sessionsRoot();
    const safePath = [codexSessionsRoot, resolve(codexSessionsRoot, "../archived_sessions")]
      .map(root => resolveSafeRegularFile(root, relative(root, resolve(path))))
      .find(Boolean);
    if (!safePath) throw new Error("Thread rollout is outside the Codex sessions directory");
    return liveSessions.read(safePath);
  }

  async function latestRecordedTurn(threadId: string) {
    const params = { threadId, limit: 1, sortDirection: "desc", itemsView: "full" };
    try {
      const page = await request("thread/turns/list", params);
      recorder.recordReviewDiffsFromRpc("thread/turns/list", params, page);
      return page?.data?.[0];
    } catch (error) {
      if (!(error instanceof Error) || !/unknown method|method not found|unsupported method|method unavailable|-32601/i.test(error.message)) throw error;
      const result = await request("thread/read", { threadId, includeTurns: true });
      recorder.recordReviewDiffsFromRpc("thread/read", params, result);
      return result?.thread?.turns?.at(-1);
    }
  }

  async function loadThreadSnapshot(threadId: string) {
    const [live, recorded] = await Promise.all([
      readLiveThread(threadId).catch(() => null),
      latestRecordedTurn(threadId).catch(() => null),
    ]);
    let turn = isTaskTurn(recorded) ? recorded : null;
    if (live?.active && isTaskTurn(live.turn) &&
        (!turn || turn.id !== live.turn.id || !["completed", "failed", "cancelled"].includes(turnStatus(turn.status))))
      turn = live.turn;
    const plan = isRecord(live) && isRecord(live.plan) && live.plan.turnId === turn?.id ? live.plan : null;
    const snapshot = { turn, plan };
    const serialized = JSON.stringify(snapshot);
    const revision = createHash("sha256").update(serialized).digest("base64url");
    const running = turnStatus(turn?.status) === "running";
    return { revision, running, snapshot, bytes: Buffer.byteLength(serialized) };
  }

  async function readThreadSnapshot(threadId: string, knownRevision: unknown) {
    let entry = cached.get(threadId);
    if (entry && entry.expires <= Date.now()) { invalidate(threadId); entry = undefined; }
    if (!entry) {
      const next = { promise: loadThreadSnapshot(threadId), expires: Infinity, bytes: 0 };
      cached.set(threadId, next);
      entry = next;
      void next.promise.then(result => {
        if (cached.get(threadId) !== next) return;
        if (!result.snapshot.turn || result.bytes > maxBytes) { invalidate(threadId); return; }
        next.expires = Date.now() + (result.running ? 1800 : 12000);
        next.bytes = result.bytes;
        cachedBytes += result.bytes;
        while (cachedBytes > maxBytes || cached.size > 32) invalidate(cached.keys().next().value!);
      }, () => { if (cached.get(threadId) === next) invalidate(threadId); });
    }
    const { revision, running, snapshot } = await entry.promise;
    return knownRevision === revision ? { revision, unchanged: true, running } : { revision, running, ...snapshot };
  }

  return { readLiveThread, readThreadSnapshot, invalidate, trim() {
    for (const [id, entry] of cached) if (entry.expires !== Infinity) invalidate(id);
    liveSessions.trim();
  }, metrics: () => ({
    snapshotCacheBytes: cachedBytes, snapshotCacheEntries: cached.size, ...liveSessions.metrics(),
  }), clear() {
    cached.clear();
    cachedBytes = 0;
    liveSessions.clear();
  } };
}
