import { mkdir } from "node:fs/promises";
import { isRecord, type Params } from "../../shared/contracts";
import { resolveLocalImage } from "../workspace/image-service";
import type { createWorkspaces } from "../workspace/workspaces";
import { createGitViews } from "./git-views";
import { createHookSettings, readProjectHooks, saveProjectHooks } from "./project-hooks";
import { createIntegrations } from "./integrations";
import { createMcpConfig } from "./mcp-config";
import { createWebSearchSettings } from "./web-search-settings";
import type { createThreadRegistry } from "./threads";
import type { CodexRequest } from "./rpc";

export function createWorkspaceRpc({
  request, workspaces, readWorkspaceThread, taskRoot, homeDir, attachmentRoot,
}: {
  request: CodexRequest;
  workspaces: ReturnType<typeof createWorkspaces>;
  readWorkspaceThread: ReturnType<typeof createThreadRegistry>["read"];
  taskRoot: string;
  homeDir: string;
  attachmentRoot: string;
}) {
  const mcpConfig = createMcpConfig(request);
  const webSearch = createWebSearchSettings(request);
  const hookSettings = createHookSettings(request);
  const hookRuns = new Map<string, { cwd: string; run: Params }>();
  const gitActions = new Set<string>();
  const integrations = createIntegrations(request, readWorkspaceThread);

  function recordHookRun(cwd: string, run: Params) {
    if (typeof run.id !== "string") return;
    hookRuns.delete(run.id);
    hookRuns.set(run.id, { cwd, run });
    if (hookRuns.size > 100) hookRuns.delete(hookRuns.keys().next().value!);
  }

  async function ensureIdleWorkspace(cwd: string) {
    let cursor: string | null | undefined;
    do {
      const page = await request<Params>("thread/list", { cwd, modelProviders: [], limit: 100, cursor });
      const threads = Array.isArray(page.data) ? page.data.filter(isRecord) : [];
      if (threads.some(thread => isRecord(thread.status) && thread.status.type === "active"))
        throw new Error("A Codex task is running in this workspace");
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
    } while (cursor);
  }

  async function validateTurnInput(input: unknown, cwd: string) {
    if (!Array.isArray(input)) return;
    for (const item of input) {
      if (isRecord(item) && item.type === "localImage") {
        try {
          item.path = resolveLocalImage(item.path, {
            cwd,
            home: homeDir,
            allowedRoots: [cwd, attachmentRoot],
          }).path;
        } catch {
          throw new Error("The attached image is unavailable");
        }
      }
    }
    const selected = input.filter((item): item is Params => isRecord(item) && item.type === "skill");
    if (!selected.length) return;
    const { skills } = await integrations.listWorkspaceSkills(cwd);
    for (const item of selected) {
      if (!skills.some(skill => skill.enabled && skill.path === item.path && skill.name === item.name)) {
        throw new Error("The selected skill is unavailable. Refresh the skills list and select it again");
      }
    }
  }

  async function execute(method: string, params: Params) {
    let result;
    if (method === "skills/list" || method === "plugin/list") {
      const projectless = params.projectless === true && params.cwd == null && !workspaces.fixedProject;
      if (projectless) await mkdir(taskRoot, { recursive: true });
      const cwd = projectless ? taskRoot : workspaces.contextDirectory(params.cwd);
      result = method === "skills/list"
        ? await integrations.listWorkspaceSkills(cwd, params.forceReload === true)
        : await integrations.listWorkspacePlugins(cwd, params.forceRefetch === true, params.installedOnly === true);
    } else if (method === "plugin/install" || method === "plugin/uninstall") {
      result = await integrations.updatePlugin(method, params, workspaces.contextDirectory(params.cwd));
    } else if (method === "mcpServerStatus/list") {
      result = await integrations.listMcpStatus(params);
    } else if (method === "host/mcp/config/list") {
      result = await mcpConfig.list(params.check);
    } else if (method === "host/mcp/config/save" || method === "host/mcp/config/remove") {
      result = await mcpConfig.update(method, params);
    } else if (method === "host/web-search/read" || method === "host/web-search/save") {
      const cwd = workspaces.contextDirectory(params.cwd);
      result = method === "host/web-search/read" ? await webSearch.read(cwd) :
        await webSearch.save(cwd, params.mode, params.revision);
    } else if (method === "mcpServer/oauth/login") {
      result = await integrations.loginMcpServer(params);
    } else if (method === "config/mcpServer/reload") {
      result = await request("config/mcpServer/reload", {});
    } else if (method === "skills/config/write") {
      result = await integrations.setSkillEnabled(params, workspaces.contextDirectory(params.cwd));
    } else if (method === "hooks/list") {
      const project = Boolean(params.cwd) && !workspaces.isTaskDirectory(params.cwd);
      const cwd = workspaces.contextDirectory(params.cwd);
      result = { ...await hookSettings.list(cwd, project), recentRuns: [...hookRuns.values()]
        .filter(entry => entry.cwd === cwd).slice(-10).reverse().map(entry => entry.run) };
    } else if (method === "host/project-hooks/update") {
      const cwd = workspaces.threadDirectory(params.cwd);
      if (workspaces.isTaskDirectory(cwd)) throw new Error("Select a project to configure hooks");
      result = await hookSettings.update(cwd, params);
    } else if (method === "host/project-hooks/read" || method === "host/project-hooks/write") {
      const cwd = workspaces.threadDirectory(params.cwd);
      result = method === "host/project-hooks/read" ? await readProjectHooks(cwd) :
        await saveProjectHooks(cwd, params.text, params.revision);
    } else if (method === "host/git/status") {
      result = await createGitViews(workspaces.threadDirectory(params.cwd)).status();
    } else if (method === "host/git/refs") {
      result = await createGitViews(workspaces.threadDirectory(params.cwd)).refs();
    } else if (method === "host/git/action") {
      const cwd = workspaces.threadDirectory(params.cwd);
      const root = workspaces.threadDirectory(await createGitViews(cwd).root());
      if (gitActions.has(root)) throw new Error("A Git operation is already running in this workspace");
      gitActions.add(root);
      try {
        await ensureIdleWorkspace(root);
        if (cwd !== root) await ensureIdleWorkspace(cwd);
        result = await createGitViews(root).action(params.action, params.value);
      } finally {
        gitActions.delete(root);
      }
    } else if (method === "host/git/review-target") {
      result = await createGitViews(workspaces.threadDirectory(params.cwd)).reviewTarget(params.target);
    } else if (method === "host/git/worktrees") {
      const entries = await createGitViews(workspaces.threadDirectory(params.cwd)).worktrees();
      result = { ...entries, worktrees: entries.worktrees.map(entry => {
        if (!entry.title) return entry;
        const canOpen = workspaces.allowsThread(entry.title);
        let removable = entry.removable;
        try { if (removable) workspaces.directory(entry.title); } catch { removable = false; }
        return { ...entry, openPath: canOpen ? workspaces.threadDirectory(entry.title) : null, removable };
      }) };
    } else if (method === "host/git/worktree/add" || method === "host/git/worktree/remove") {
      const cwd = workspaces.threadDirectory(params.cwd);
      const git = createGitViews(cwd);
      if (method === "host/git/worktree/add") {
        await git.addWorktree(params.path, params.branch, workspaces.directory, workspaces.canSelect, params.parent);
      } else {
        const path = workspaces.directory(params.path);
        await ensureIdleWorkspace(path);
        await git.removeWorktree(path);
      }
      result = { ok: true };
    } else {
      result = await request(method, params);
    }
    return result;
  }

  return { execute, validateTurnInput, recordHookRun, clear: () => hookRuns.clear() };
}
