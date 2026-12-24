import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Params, WorkspaceProject } from "../../shared/contracts";
import type { ThreadInfo } from "./threads";
import type { CodexRequest } from "./rpc";
import type { createSidebarProjects } from "./sidebar-projects";
import type { createWorkspaces } from "../workspace/workspaces";

export function createProjectService({
  request,
  workspaces,
  sidebarProjects,
  markProjectlessThread,
  threadManagementParams,
  home,
}: {
  request: CodexRequest;
  workspaces: ReturnType<typeof createWorkspaces>;
  sidebarProjects: ReturnType<typeof createSidebarProjects>;
  markProjectlessThread: (thread: ThreadInfo) => ThreadInfo & { projectless?: boolean };
  threadManagementParams: (method: string, input: Params) => Promise<Params>;
  home: () => string;
}) {
  const pendingProjectCreations = new Map<string, Promise<WorkspaceProject>>();
  async function listWorkspaceProjects(): Promise<WorkspaceProject[]> {
    const projects = await sidebarProjects.list();
    return projects.flatMap((project) => {
      const roots = (project.roots || [])
        .filter((root) => workspaces.allowsThread(root.path) && !workspaces.isTaskDirectory(root.path))
        .map((root) => workspaces.threadDirectory(root.path));
      return roots.length ? [{ id: project.id, name: project.name, cwd: roots[0], roots }] : [];
    });
  }

  function projectFields(paths: unknown, projectName: unknown, legacy = false) {
    if (!Array.isArray(paths) || !paths.length || paths.length > 32)
      throw new Error("Add at least one source folder");
    const roots = [
      ...new Set(
        paths.map((path) => {
          if (workspaces.isTaskDirectory(path)) throw new Error("Choose a project folder inside this directory");
          return workspaces.threadDirectory(path);
        }),
      ),
    ];
    const cwd = roots[0];
    const name = legacy ? basename(cwd) || cwd : typeof projectName === "string" ? projectName.trim() : "";
    if (!name || name.length > 128) throw new Error("Enter a project name");
    return { cwd, name, roots };
  }

  async function addWorkspaceProject(params: Params) {
    const legacy = typeof params.cwd === "string" && params.roots == null;
    const { cwd, name, roots } = projectFields(legacy ? [params.cwd] : params.roots, params.name, legacy);
    const key = JSON.stringify([legacy, name, roots]);
    const pending = pendingProjectCreations.get(key);
    if (pending) return pending;

    const creation = listWorkspaceProjects().then(async (projects) => {
      const existing = projects.find((project) =>
        legacy
          ? project.roots.includes(cwd)
          : project.name === name &&
            project.roots.length === roots.length &&
            project.roots.every((path, index) => path === roots[index]),
      );
      if (existing) return { ...existing, cwd };

      // Codex retains idempotency keys after project deletion. Give each new project its own key.
      const { project } = await request("project/create", {
        name,
        roots: roots.map((path) => ({ path })),
        idempotencyKey: randomUUID(),
      });
      sidebarProjects.invalidate();
      return { id: project.id, name: project.name, cwd, roots };
    });
    pendingProjectCreations.set(key, creation);
    try {
      return await creation;
    } finally {
      if (pendingProjectCreations.get(key) === creation) pendingProjectCreations.delete(key);
    }
  }

  async function listProjectThreads(projectId: string) {
    const members = new Map<string, ThreadInfo>();
    let cursor: string | null | undefined;
    do {
      // Include directory and linked-worktree matches as well as explicit members.
      const page: { data: ThreadInfo[]; nextCursor?: string | null } = await request("thread/list", {
        archived: false,
        modelProviders: [],
        limit: 100,
        cursor,
      });
      const allowed = page.data.filter((thread) => workspaces.allowsThread(thread.cwd));
      const grouped = await sidebarProjects.group(allowed.map(markProjectlessThread), home());
      for (const thread of grouped) if (thread.sidebarProject?.id === projectId) members.set(thread.id, thread);
      cursor = page.nextCursor;
    } while (cursor);
    return members;
  }

  async function changeWorkspaceProject(method: string, params: Params) {
    const project = (await listWorkspaceProjects()).find((item) => item.id === params.projectId);
    if (!project) throw new Error("Project is unavailable");
    if (method === "host/project/chat-counts") {
      const members = await listProjectThreads(project.id);
      const active = [...members.values()].filter((thread) => thread.status?.type === "active").length;
      return { total: members.size, active };
    }
    if (method === "host/project/archive-threads") {
      const members = await listProjectThreads(project.id);
      for (const threadId of members.keys()) await threadManagementParams("thread/archive", { threadId });
      const archivedThreadIds: string[] = [];
      for (const threadId of members.keys()) {
        try {
          await request("thread/archive", await threadManagementParams("thread/archive", { threadId }));
          archivedThreadIds.push(threadId);
        } catch (error) {
          return { archivedThreadIds, error: error instanceof Error ? error.message : String(error) };
        }
      }
      return { archivedThreadIds };
    }
    if (method === "host/project/remove") {
      await request("project/delete", { projectId: project.id });
      sidebarProjects.invalidate();
      return {};
    }
    const { cwd, name, roots } = projectFields(params.roots, params.name);
    await request("project/update", { projectId: project.id, name, roots: roots.map((path) => ({ path })) });
    sidebarProjects.invalidate();
    return { id: project.id, name, cwd, roots };
  }

  return {
    listWorkspaceProjects,
    addWorkspaceProject,
    changeWorkspaceProject,
    clearPending: () => pendingProjectCreations.clear(),
  };
}
