import type { createCodexTaskRunner } from "../codex/task-runner";
import type { ImStore, Task } from "./store";
import type { Bot, Incoming } from "./types";

type Runner = ReturnType<typeof createCodexTaskRunner>;
type Project = { cwd: string; name: string };
export type StandaloneProjects = {
  create: () => string;
  allowed: (cwd: string) => boolean;
  allowedHistory?: (cwd: string) => boolean;
};

export function createImProjectScope({
  store, project, runner, runnerForProject, listProjects, standalone, now, stopped,
}: {
  store: ImStore;
  project: string;
  runner: Runner;
  runnerForProject?: (cwd: string) => Runner;
  listProjects?: () => Promise<Project[]>;
  standalone?: StandaloneProjects;
  now: () => number;
  stopped: () => boolean;
}) {
  const defaultProjects = standalone ? [] : [{ cwd: project, name: "默认项目" }];
  let projects = defaultProjects;
  const storedPaths = standalone ? store.taskDirectories() : [];
  const standalonePaths = new Set(standalone ? storedPaths.filter(standalone.allowed) : []);
  const historicalPaths = standalone?.allowedHistory ? storedPaths.filter(standalone.allowedHistory) : [];
  const knownProjects = new Set([project, ...standalonePaths, ...historicalPaths].filter(Boolean));
  let projectRefreshAt = 0;
  let refreshingProjects = false;
  let projectsLoaded = !listProjects || !runnerForProject;
  const projectPaths = () => projects.map(item => item.cwd);
  const runnablePaths = () => [...new Set([project, ...projectPaths(), ...standalonePaths, ...historicalPaths].filter(Boolean))];
  const taskScope = () => [...knownProjects];
  const selectedProject = (bot: Bot, chat: Pick<Incoming, "chatId" | "kind">) =>
    store.chatProject(bot, chat, standalone ? "" : project);
  const runnerAt = (cwd: string) => cwd === project ? runner : runnerForProject!(cwd);
  const taskRunner = (task: Task) => runnerAt(task.cwd!);
  async function refreshProjects() {
    if (!listProjects || !runnerForProject || refreshingProjects || projectRefreshAt > now()) return;
    refreshingProjects = true;
    projectRefreshAt = now() + 30_000;
    try {
      const available = await listProjects();
      if (!stopped()) {
        projects = [...new Map([...defaultProjects, ...available].map(item => [item.cwd, item])).values()];
        for (const { cwd } of projects) knownProjects.add(cwd);
      }
    } catch { /* Keep the last verified list during a temporary RPC outage. */ }
    finally { refreshingProjects = false; projectsLoaded = true; }
  }

  function createStandaloneDirectory() {
    const cwd = standalone!.create();
    standalonePaths.add(cwd);
    knownProjects.add(cwd);
    return cwd;
  }

  return {
    get projects() { return projects; },
    get loaded() { return projectsLoaded; },
    projectPaths, runnablePaths, taskScope, selectedProject, runnerAt, taskRunner, refreshProjects,
    createStandaloneDirectory,
    isStandalonePath: (cwd: string) => standalonePaths.has(cwd),
  };
}
