import { mkdirSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { resolveBrowsePath } from "./folder-service.ts";

function contains(root: string, directory: string) {
  const child = relative(root, directory);
  return child === "" || (child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child));
}

function existingDirectory(path: string) {
  const canonical = realpathSync.native(path);
  if (!statSync(canonical).isDirectory()) throw new Error("Directory not found");
  return canonical;
}

export function createWorkspaces({
  defaultPath,
  home,
  stateDir,
  managedProjectsDir,
  taskRoot,
  configured,
  fallbackRoots,
  privateDirectories,
}: {
  defaultPath: string;
  home: string;
  stateDir: string;
  managedProjectsDir: string;
  taskRoot: string;
  configured: string;
  fallbackRoots: string[];
  privateDirectories: string[];
}) {
  const defaultCwd = defaultPath ? existingDirectory(defaultPath) : "";
  if (defaultCwd && (
    privateDirectories.some((path) => contains(path, defaultCwd) || contains(defaultCwd, path)) ||
    contains(defaultCwd, stateDir) ||
    contains(taskRoot, defaultCwd)
  )) {
    throw new Error("The default project must be outside private state directories");
  }
  const explicitRoots = configured
    .split(delimiter)
    .map((path) => path.trim())
    .filter(Boolean)
    .map((path) => {
      if (!isAbsolute(path)) throw new Error("AI_WORKBENCH_PROJECT_ROOTS must contain absolute directory paths");
      const root = existingDirectory(path);
      if (
        contains(root, stateDir) ||
        privateDirectories.some((directory) => contains(root, directory) || contains(directory, root))
      ) {
        throw new Error(
          "AI_WORKBENCH_PROJECT_ROOTS must point to project directories outside the state directories",
        );
      }
      return root;
    });
  const additional = explicitRoots.length ? explicitRoots : fallbackRoots.map(existingDirectory);
  const roots = [...new Set([defaultCwd, ...additional].filter(Boolean))];
  const locations = roots.filter(
    (root) => root !== defaultCwd || !additional.some((parent) => parent !== root && contains(parent, root)),
  );
  const fixedProject = Boolean(defaultCwd) && additional.length === 0;

  function isTaskDirectory(path: unknown) {
    return (
      !fixedProject &&
      typeof path === "string" &&
      isAbsolute(path) &&
      relative(taskRoot, path) !== "" &&
      contains(taskRoot, path)
    );
  }

  function canBrowse(path: string) {
    return (
      !privateDirectories.some((directory) => contains(directory, path)) &&
      (!contains(stateDir, path) || contains(managedProjectsDir, path) || Boolean(defaultCwd && contains(defaultCwd, path)))
    );
  }

  function canSelect(path: string) {
    return (
      canBrowse(path) &&
      (path === defaultCwd ||
        (!contains(path, stateDir) && !privateDirectories.some((directory) => contains(path, directory))))
    );
  }

  function browseDirectory(input: unknown = defaultCwd || roots[0], allowedRoots = roots) {
    if (typeof input !== "string" || !input || input.includes("\0"))
      throw new Error("Invalid workspace directory");
    const path = existingDirectory(resolveBrowsePath(input, allowedRoots, home));
    if (!allowedRoots.some((root) => contains(root, path)) || !canBrowse(path))
      throw new Error("Directory is outside allowed roots");
    return path;
  }

  function directory(input: unknown = defaultCwd, allowedRoots = roots) {
    if (isTaskDirectory(input)) {
      const path = existingDirectory(input as string);
      if (!isTaskDirectory(path) || privateDirectories.some((root) => contains(root, path)))
        throw new Error("Directory is outside allowed roots");
      return path;
    }
    const path = browseDirectory(input, allowedRoots);
    if (!canSelect(path)) throw new Error("Choose a project folder inside this directory");
    return path;
  }

  function threadDirectory(input: unknown = defaultCwd) {
    const cwd = directory(input);
    if (fixedProject && cwd !== defaultCwd) throw new Error("Only the current workbench project is available");
    return cwd;
  }

  function allowsThread(input: unknown) {
    if (typeof input !== "string" || !input) return false;
    try {
      threadDirectory(input);
      return true;
    } catch {
      return false;
    }
  }

  function createTaskDirectory() {
    if (fixedProject) throw new Error("Project switching is unavailable for this instance");
    mkdirSync(taskRoot, { recursive: true });
    return mkdtempSync(join(taskRoot, "chat-"));
  }

  function contextDirectory(input: unknown) {
    if (input || defaultCwd) return threadDirectory(input || undefined);
    mkdirSync(taskRoot, { recursive: true });
    return taskRoot;
  }

  return {
    defaultCwd,
    roots,
    locations,
    fixedProject,
    browseDirectory,
    directory,
    canBrowse,
    canSelect,
    threadDirectory,
    allowsThread,
    isTaskDirectory,
    createTaskDirectory,
    contextDirectory,
  };
}
