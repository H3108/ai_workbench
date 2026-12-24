import { resolve } from "node:path";
import { createProjectService } from "./projects";
import { isRecord, type Params } from "../../shared/contracts";
import { isAllowedBrowserRpcMethod } from "../auth/server-security";
import type { createWorkspaces } from "../workspace/workspaces";
import type { createDiffRecorder } from "../review/recorder";
import { createGitViews } from "./git-views";
import { addChatReferenceContext } from "./chat-reference";
import { applySelectedProvider, type TaskWorkbench } from "./model-provider";
import { createThreadSnapshots } from "./thread-snapshots";
import { createWorkspaceRpc } from "./workspace-rpc";
import { createSidebarProjects } from "./sidebar-projects";
import type { createThreadRegistry } from "./threads";
import type { ThreadInfo } from "./threads";
import type { CodexRequest } from "./rpc";

type Dependencies = {
  request: CodexRequest;
  threads: ReturnType<typeof createThreadRegistry>;
  workspaces: ReturnType<typeof createWorkspaces>;
  workbench: TaskWorkbench;
  recorder: ReturnType<typeof createDiffRecorder>;
  codexHome: string;
  taskRoot: string;
  homeDir: string;
  attachmentRoot: string;
  runtimeTools?: Params[] | (() => Params[]);
};

const imMethods = new Set(["thread/start", "thread/resume", "turn/start", "turn/interrupt", "thread/read", "thread/turns/list"]);
const threadManagementMethods = new Set([
  "thread/name/set",
  "thread/archive",
  "thread/unarchive",
  "thread/fork",
  "thread/compact/start",
  "review/start",
]);
const threadScopedMethods = new Set([
  "thread/resume",
  "thread/goal/get",
  "thread/goal/set",
  "thread/goal/clear",
  "thread/delete",
  "thread/turns/list",
  "thread/queue/add",
  "thread/queue/list",
  "thread/queue/delete",
  "thread/queue/update",
  "thread/queue/reorder",
  "thread/queue/start",
  "host/thread/live",
  "host/thread/snapshot",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
]);

export function createTaskService({
  request,
  threads,
  workspaces,
  workbench,
  recorder,
  codexHome,
  taskRoot,
  homeDir,
  attachmentRoot,
  runtimeTools = [],
}: Dependencies) {
  const sidebarProjects = createSidebarProjects(request);
  const readWorkspaceThread = threads.read;
  let codexSessionsRoot = resolve(codexHome, "sessions");

  const snapshots = createThreadSnapshots({ request, threads, recorder, sessionsRoot: () => codexSessionsRoot });
  const workspaceRpc = createWorkspaceRpc({ request, workspaces, readWorkspaceThread, taskRoot, homeDir, attachmentRoot });

  function markProjectlessThread(thread: ThreadInfo) {
    return workspaces.isTaskDirectory(thread.cwd) ? { ...thread, projectless: true } : thread;
  }

  const {listWorkspaceProjects,addWorkspaceProject,changeWorkspaceProject,clearPending} = createProjectService({
    request, workspaces, sidebarProjects, markProjectlessThread, threadManagementParams, home:()=>resolve(codexSessionsRoot,"..")
  });

  async function threadManagementParams(method: string, params: Record<string, unknown>) {
    const { threadId } = params;
    if (typeof threadId !== "string" || !threadId.trim()) throw new Error("Invalid thread id");
    const name = typeof params.name === "string" ? params.name.trim() : "";
    if (method === "thread/name/set" && !name) throw new Error("Enter a thread name");

    const thread = await readWorkspaceThread(threadId);
    if (thread.status?.type === "active") {
      if (method === "thread/archive") throw new Error("Wait for the current turn to finish before archiving");
      if (method === "thread/fork" || method === "thread/compact/start" || method === "review/start")
        throw new Error("Wait for the current turn to finish");
    }
    if (method === "thread/fork")
      return {
        threadId, cwd: workspaces.threadDirectory(thread.cwd), excludeTurns: true,
        ...(params.attachToSource === true ? { attachToSource: true, threadSource: "sideTask" } : {}),
      };
    if (method === "review/start") {
      const target = await createGitViews(workspaces.threadDirectory(thread.cwd)).reviewTarget(params.target);
      return { threadId, target, delivery: "inline" };
    }
    return method === "thread/name/set" ? { threadId, name } : { threadId };
  }

  const interrupts = new Map<string, Promise<unknown>>();

  function interrupt(params: Params) {
    if (typeof params.turnId !== "string" || !params.turnId) throw new Error("Invalid turn id");
    const key = JSON.stringify([params.threadId, params.turnId]);
    const pending = interrupts.get(key);
    if (pending) return pending;
    const current = request<unknown>("turn/interrupt", params).finally(() => {
      if (interrupts.get(key) === current) interrupts.delete(key);
    });
    interrupts.set(key, current);
    return current;
  }

  async function execute(method: string, input: Params, source: "web" | "im" = "web", imProject = workspaces.defaultCwd) {
    if (source === "im" && !imMethods.has(method)) throw new Error("Unsupported IM task method");
    if (source === "im" && workspaces.threadDirectory(imProject) !== imProject)
      throw new Error("Invalid IM project");
    if (!isAllowedBrowserRpcMethod(method)) throw new Error("RPC method is not available to browser clients");
    const params: Params = threadManagementMethods.has(method)
      ? await threadManagementParams(method, input)
      : { ...input };
    if (method === "thread/list") {
      if (params.attachedToThreadId != null) await threads.directory(params.attachedToThreadId);
      if (workspaces.fixedProject) params.cwd = workspaces.defaultCwd;
      else delete params.cwd;
      params.modelProviders ??= [];
    }
    if (method === "thread/start") {
      // Tool definitions belong to this host, never to the browser's RPC input.
      delete params.dynamicTools;
      const tools = typeof runtimeTools === 'function' ? runtimeTools() : runtimeTools;
      if (source === 'web' && tools?.length) params.dynamicTools = tools;
      if (!workspaces.fixedProject && (params.projectless === true || (!params.cwd && !workspaces.defaultCwd))) {
        params.cwd = workspaces.createTaskDirectory();
        delete params.projectId;
      }
      delete params.projectless;
      const taskCwd = workspaces.threadDirectory(params.cwd);
      params.cwd = taskCwd;
      delete params.runtimeWorkspaceRoots;
      if (source === "im" && params.cwd !== imProject)
        throw new Error("IM task is outside the default project");
      if (params.projectId != null) {
        const project = (await listWorkspaceProjects()).find(
          (project) => project.id === params.projectId && project.roots.includes(taskCwd),
        );
        if (!project) throw new Error("The project does not match the workspace directory");
        params.runtimeWorkspaceRoots = project.roots;
      }
    }
    let threadCwd: string | undefined;
    if (threadScopedMethods.has(method)) {
      const scopedThreadId = typeof params.threadId === "string" ? params.threadId : (() => { throw new Error("Invalid thread id"); })();
      threadCwd = await threads.directory(scopedThreadId);
      if (source === "im" && threadCwd !== imProject)
        throw new Error("IM task is outside the default project");
      if (params.cwd != null && workspaces.threadDirectory(params.cwd) !== threadCwd) {
        throw new Error("The thread belongs to a different workspace");
      }
      if (method === "turn/interrupt") return interrupt(params);
      if (method === "turn/start") {
        params.cwd = threadCwd;
        if (source === "web" && isRecord(params.sandboxPolicy) && params.sandboxPolicy.type === "workspaceWrite") {
          const projectId = typeof params.threadId === "string" ? threads.get(params.threadId)?.projectId : undefined;
          const project = projectId ? (await listWorkspaceProjects()).find((item) => item.id === projectId) : null;
          params.sandboxPolicy = {
            ...params.sandboxPolicy,
            writableRoots: [...new Set([threadCwd, ...(project?.roots || [])])],
          };
        }
      }
      if (method === "thread/resume") delete params.cwd;
    }
    if (method === "permissionProfile/list") params.cwd = workspaces.contextDirectory(params.cwd);
    await applySelectedProvider(method, params, workbench, threads);
    if (method === "thread/goal/set") {
      const { threadId, status, objective, tokenBudget } = params;
      if (objective !== undefined && (typeof objective !== "string" || !objective.trim() || objective.length > 4000))
        throw new Error("Enter a goal of up to 4,000 characters");
      if (status !== undefined && (typeof status !== "string" || !["active", "paused"].includes(status))) throw new Error("Invalid goal status");
      if (tokenBudget != null && (typeof tokenBudget !== "number" || !Number.isSafeInteger(tokenBudget) || tokenBudget < 1))
        throw new Error("Enter a positive token budget");
      return request(method, { threadId, origin: "user", objective: objective?.trim(), status, tokenBudget });
    }
    if (method === "thread/goal/get" || method === "thread/goal/clear")
      return request(method, { threadId: params.threadId });
    if (method === "turn/start" && typeof params.planMode === "boolean") {
      if (typeof params.model === "string" && params.model) {
        params.collaborationMode = {
          mode: params.planMode ? "plan" : "default",
          settings: { model: params.model, reasoning_effort: params.effort ?? null, developer_instructions: null },
        };
      }
      delete params.planMode;
    }
    if (threadCwd && ["turn/start", "turn/steer", "thread/queue/add", "thread/queue/update"].includes(method)) {
      await workspaceRpc.validateTurnInput(params.input, threadCwd);
      await addChatReferenceContext(params.input, params.threadId, request, threads.directory);
    }
    const catalog = method === "model/list" ? await workbench.gatewayModels() : null;
    let result;
    if (catalog) {
      result = {
        data: catalog.models.map(model => ({
          ...model,
          model: model.id,
          displayName: model.id,
          isDefault: model.id === catalog.model,
        })),
        nextCursor: null,
      };
    } else if (method === "host/thread/live") {
      result = await snapshots.readLiveThread(typeof params.threadId === "string" ? params.threadId : (() => { throw new Error("Invalid thread id"); })());
    } else if (method === "host/thread/snapshot") {
      result = await snapshots.readThreadSnapshot(typeof params.threadId === "string" ? params.threadId : (() => { throw new Error("Invalid thread id"); })(), params.revision);
    } else if (method === "host/project/list") {
      result = { data: await listWorkspaceProjects() };
    } else if (method === "host/project/add") {
      result = await addWorkspaceProject(params);
    } else if (["host/project/update", "host/project/remove", "host/project/archive-threads", "host/project/chat-counts"].includes(method)) {
      result = await changeWorkspaceProject(method, params);
    } else {
      result = await workspaceRpc.execute(method, params);
    }
    if (method === "thread/list" && Array.isArray(result.data)) {
      result.data = result.data.filter((thread: unknown): thread is Params => isRecord(thread) && workspaces.allowsThread(thread.cwd));
      result.data.forEach(threads.record);
      result.data = result.data.map(markProjectlessThread);
      result.data = await sidebarProjects.group(result.data, resolve(codexSessionsRoot, ".."));
    } else if (
      ["thread/start", "thread/read", "thread/fork", "thread/resume", "thread/unarchive"].includes(method) &&
      result.thread
    ) {
      if (!workspaces.allowsThread(result.thread.cwd)) throw new Error("Thread is outside available projects");
      if (source === "im" && workspaces.threadDirectory(result.thread.cwd) !== imProject)
        throw new Error("IM task is outside the default project");
      threads.record(result.thread);
      if (source === "im" || method === "thread/resume" || method === "thread/unarchive") {
        recorder.recordReviewDiffsFromRpc(method, params, result);
        return result;
      }
      result.thread = markProjectlessThread(result.thread);
      [result.thread] = await sidebarProjects.group([result.thread], resolve(codexSessionsRoot, ".."));
    }
    recorder.recordReviewDiffsFromRpc(method, params, result);
    return result;
  }

  function reset(home = codexHome) {
    codexSessionsRoot = resolve(home, "sessions");
    sidebarProjects.invalidate();
    clearPending();
    interrupts.clear();
    snapshots.clear();
    workspaceRpc.clear();
    threads.clear();
  }

  return { execute, reset, markProjectlessThread, recordHookRun: workspaceRpc.recordHookRun, invalidateProjects: sidebarProjects.invalidate,
    invalidateSnapshot: snapshots.invalidate, trimCaches: snapshots.trim, metrics: snapshots.metrics };
}
