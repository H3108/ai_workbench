import type { ImConversation } from "../../shared/contracts";
import type { BotConnectionStatus, ScheduleModelState } from "../../shared/operations";
import type { Connection } from "./connections";
import type { ImStore, Status, Task } from "./store";
import { platforms, type Bot, type Platform } from "./types";
import type { createImProjectScope, StandaloneProjects } from "./project-scope";

export const labels: Record<Status, string> = {
  queued: "排队中",
  running: "运行中",
  approval: "等待审批",
  cancelling: "取消中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

export function createImStatus({
  store, project, standalone, scope, connections, pausedPlatforms, hasProjectList, recoveryHint, modelState,
}: {
  store: ImStore;
  project: string;
  standalone?: StandaloneProjects;
  scope: ReturnType<typeof createImProjectScope>;
  connections: Map<Platform, Connection>;
  pausedPlatforms: readonly string[];
  hasProjectList: boolean;
  recoveryHint: (id: number) => string;
  modelState?: () => ScheduleModelState;
}) {
  function botStatus(platform: Platform, bot: Bot | null): BotConnectionStatus {
    return {
      platform,
      ownerBound: Boolean(bot?.ownerId),
      state: pausedPlatforms.includes(platform) ? "paused" : bot ? (connections.get(platform)?.phase ?? "connecting") : "unconfigured",
    };
  }

  function snapshot() {
    // Recheck visible directories on every snapshot, including after project removal.
    const paths = scope.runnablePaths();
    const allowed = standalone?.allowedHistory;
    const verified = new Map<string, boolean>();
    function visible({ cwd }: Task) {
      if (!allowed) return true;
      if (!cwd) return false;
      if (!verified.has(cwd)) verified.set(cwd, allowed(cwd));
      return verified.get(cwd);
    }
    const recent = store.recentTasks(paths).filter(visible);
    const conversations: ImConversation[] = store.recentConversations(paths)
      .filter(({ root }) => visible(root))
      .map(({ root, turns }) => ({
        id: root.id,
        platform: root.platform,
        cwd: root.cwd,
        projectless: root.cwd != null && scope.isStandalonePath(root.cwd),
        threadId: root.threadId,
        prompt: root.prompt,
        turnCount: root.turnCount,
        turns: turns.map(turn => ({
          ...turn,
          turn: store.conversationTurn(turn.id),
          status: labels[turn.status],
          result: turn.result || recoveryHint(turn.id),
        })),
      }));
    return {
      project: standalone ? null : project,
      projectless: Boolean(standalone),
      projects: scope.projects,
      unassigned: store.unassignedCount(),
      ...(modelState && { modelState: modelState() }),
      bots: platforms.map((platform) => {
        const bot = store.bot(platform);
        const connection = connections.get(platform);
        return {
          ...botStatus(platform, bot),
          appId: bot?.appId ?? "",
          message: pausedPlatforms.includes(platform)
            ? "此实例已暂停该机器人连接。修改 AI_WORKBENCH_PAUSED_BOTS 并重启后可恢复。"
            : connection?.message ?? "",
          delivery: bot ? store.deliveryMetrics(bot) : { pending: 0, retrying: 0 },
          groups: bot ? store.groups(bot).map(group => ({ ...group,
            ...(hasProjectList ? { cwd: scope.selectedProject(bot, { chatId: group.chatId, kind: "group" }) } : {}),
          })) : [],
        };
      }),
      conversations,
      tasks: recent.map(({ id, platform, prompt, status, threadId, result, createdAt, cwd }) => ({
        id,
        platform,
        prompt,
        status: labels[status],
        threadId,
        result: result || recoveryHint(id),
        createdAt,
        cwd,
        projectless: cwd != null && scope.isStandalonePath(cwd),
      })),
    };
  }

  return { botStatus, snapshot };
}
