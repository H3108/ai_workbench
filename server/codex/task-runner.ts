import { turnStatus, type TurnOutcome } from "../../shared/task-lifecycle";
import { isRecord, isTaskTurn, type Params, type TaskTurn } from "../../shared/contracts";

type Request = (method: string, params: Params) => Promise<unknown>;
type Reply = { status: TurnOutcome; text: string };

export function turnReply(turn: TaskTurn | undefined, finalMessage = ""): Reply {
  const text = turn?.items
    ?.filter((item) => item.type === "agentMessage" && item.phase !== "commentary")
    .at(-1)?.text;
  switch (turnStatus(turn?.status)) {
    case "completed":
      return { status: "completed", text: typeof text === "string" && text ? text : finalMessage };
    case "failed":
      return { status: "failed", text: "Codex 执行失败，详情可在工作台查看。" };
    case "cancelled":
      return { status: "cancelled", text: "Codex 已停止当前任务。" };
    default:
      return { status: "interrupted", text: "执行连接已断开，可在工作台核对任务记录。" };
  }
}

export function createCodexTaskRunner(
  request: Request,
  cwd: string,
  ready: () => boolean,
  options?: { permission: "read-only" | "workspace-write"; model: string },
) {
  const policy = options?.permission === "read-only" ? "never" : "on-request";
  const model = options?.model ? { model: options.model } : {};

  return {
    ready,
    async createThread() {
      const result = await request("thread/start", {
        cwd,
        sandbox: options?.permission ?? "workspace-write",
        ...model,
        approvalPolicy: policy,
      });
      if (!isRecord(result) || !isRecord(result.thread) || !result.thread.id)
        throw new Error("Codex 未创建对话。");
      return String(result.thread.id);
    },
    async resumeThread(threadId: string) {
      const result = await request("thread/resume", { threadId, cwd, excludeTurns: true });
      if (!isRecord(result) || !isRecord(result.thread) || result.thread.id !== threadId)
        throw new Error("Codex 对话无法恢复。");
      const status = result.thread.status;
      if (!isRecord(status) || status.type !== "idle") throw new Error("Codex 对话尚未空闲。");
      return threadId;
    },
    async start(threadId: string, prompt: string, imagePath?: string) {
      const result = await request("turn/start", {
        threadId,
        cwd,
        input: [{ type: "text", text: prompt }, ...(imagePath ? [{ type: "localImage", path: imagePath }] : [])],
        approvalPolicy: policy,
        ...model,
        sandboxPolicy:
          options?.permission === "read-only"
            ? { type: "readOnly", networkAccess: false }
            : {
                type: "workspaceWrite",
                writableRoots: [cwd],
                networkAccess: false,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              },
      });
      if (!isRecord(result) || !isTaskTurn(result.turn)) throw new Error("Codex 未启动任务。");
      return result.turn;
    },
    async cancel(threadId: string, turnId: string) {
      await request("turn/interrupt", { threadId, turnId });
    },
    async inspect(threadId: string, turnId: string | null) {
      // A new message can start a different turn in the same conversation.
      if (!turnId) return { status: "unknown" as const };
      // A failed read is not evidence that execution stopped.
      let turn: unknown;
      try {
        const page = await request("thread/turns/list", {
          threadId,
          limit: 12,
          sortDirection: "desc",
          itemsView: "full",
        });
        if (isRecord(page) && Array.isArray(page.data)) turn = page.data.find(item => isTaskTurn(item) && item.id === turnId);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !/method not found|unsupported method|unknown method|-32601/i.test(error.message)
        )
          throw error;
      }
      if (!isTaskTurn(turn) || (turnId && turn.id !== turnId)) {
        const result = await request("thread/read", { threadId, includeTurns: true });
        const turns: unknown[] =
          isRecord(result) && isRecord(result.thread) && Array.isArray(result.thread.turns)
            ? result.thread.turns
            : [];
        turn = turns.find((item) => isRecord(item) && item.id === turnId);
      }
      if (!isTaskTurn(turn) || turnStatus(turn.status) === "interrupted") return { status: "unknown" as const };
      if (turnStatus(turn.status) === "running") return { status: "running" as const, turnId: turn.id, text: "" };
      return turnReply(turn);
    },
  };
}
