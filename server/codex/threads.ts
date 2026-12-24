import type { createWorkspaces } from "../workspace/workspaces";
import type { CodexRequest } from "./rpc";

export type ThreadInfo = {
  id: string;
  cwd: string;
  projectId?: string | null;
  path?: string;
  modelProvider?: string;
  status?: { type?: string };
};

// Keep metadata only. Never retain complete conversation turns in the directory cache.
export function createThreadRegistry(
  request: CodexRequest,
  workspaces: ReturnType<typeof createWorkspaces>,
  limit = 1024,
) {
  const known = new Map<string, ThreadInfo | null>();
  const loading = new Map<string, Promise<ThreadInfo>>();
  let generation = 0;

  function record(thread: ThreadInfo) {
    if (!thread || typeof thread.id !== "string" || typeof thread.cwd !== "string") return;
    const { id, cwd, projectId, path, modelProvider } = thread;
    const last = known.get(id);
    known.delete(id);
    known.set(
      id,
      workspaces.allowsThread(cwd)
        ? {
            id,
            cwd,
            projectId,
            path: path ?? last?.path,
            modelProvider: modelProvider ?? last?.modelProvider,
          }
        : null,
    );
    if (known.size > limit) known.delete(known.keys().next().value!);
  }

  function read(threadId: unknown): Promise<ThreadInfo> {
    if (typeof threadId !== "string" || !threadId.trim()) return Promise.reject(new Error("Invalid thread id"));
    const existing = loading.get(threadId);
    if (existing) return existing;
    const epoch = generation;
    const load = request<{ thread: ThreadInfo }>("thread/read", { threadId, includeTurns: false })
      .then(({ thread }) => {
        if (generation !== epoch) throw new Error("Codex app-server exited");
        if (thread?.id !== threadId || !workspaces.allowsThread(thread.cwd))
          throw new Error("Thread is outside available projects");
        record(thread);
        return thread;
      })
      .finally(() => {
        if (loading.get(threadId) === load) loading.delete(threadId);
      });
    loading.set(threadId, load);
    return load;
  }

  async function directory(id: unknown) {
    if (typeof id !== "string" || !id.trim()) throw new Error("Invalid thread id");
    const cached = known.get(id);
    if (cached === null) throw new Error("Thread is outside available projects");
    return workspaces.threadDirectory((cached ?? (await read(id))).cwd);
  }

  function clear() {
    generation++;
    known.clear();
    loading.clear();
  }
  return { record, read, directory, clear, get: (id: string) => known.get(id) };
}
