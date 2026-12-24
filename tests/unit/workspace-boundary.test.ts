import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createWorkspaces } from "../../server/workspace/workspaces";
import { directoryLinkType } from "./filesystem-fixtures";
import { terminalEnvironment } from "../../server/terminal/terminal-service";

test("the terminal keeps the shell environment without inheriting service secrets or runtime injection", () => {
  const env = terminalEnvironment({
    Path: "bin",
    HOME: "home",
    LANG: "zh_CN",
    SystemRoot: "windows",
    CODEX_WEBUI_PASSWORD: "example",
    openai_api_key: "example",
    AI_WORKBENCH_CODEX_HOME: "instance",
    CODEX_WEBUI_ACCESS_TOKEN: "test",
    AI_WORKBENCH_PASSWORD: "example",
    AI_WORKBENCH_ACCESS_TOKEN: "test",
    CUSTOM_TOKEN: "sensitive",
    NODE_OPTIONS: "--inspect",
    LD_PRELOAD: "example",
  });
  expect(env).toEqual({ Path: "bin", HOME: "home", LANG: "zh_CN", SystemRoot: "windows" });
});

test("private directories, missing thread metadata and escaped links are never valid project roots", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "workspace-boundary-")));
  try {
    const stateDir = join(home, "data");
    const managedProjectsDir = join(stateDir, "projects");
    const taskRoot = join(stateDir, "standalone");
    const privateRoot = join(home, ".ssh");
    const project = join(managedProjectsDir, "project");
    const chat = join(taskRoot, "chat-one");
    for (const path of [privateRoot, project, chat]) mkdirSync(path, { recursive: true });
    const options = {
      defaultPath: project,
      home,
      stateDir,
      managedProjectsDir,
      taskRoot,
      configured: "",
      fallbackRoots: [home],
      privateDirectories: [privateRoot],
    };
    const scope = createWorkspaces(options);
    expect(scope.allowsThread(undefined)).toBe(false);
    expect(scope.allowsThread(chat)).toBe(true);
    expect(scope.allowsThread(taskRoot)).toBe(false);
    expect(scope.allowsThread(privateRoot)).toBe(false);
    symlinkSync(privateRoot, join(home, "alias"), directoryLinkType);
    symlinkSync(privateRoot, join(taskRoot, "linked"), directoryLinkType);
    expect(scope.allowsThread(join(home, "alias"))).toBe(false);
    expect(scope.allowsThread(join(taskRoot, "linked"))).toBe(false);
    expect(() => createWorkspaces({ ...options, defaultPath: privateRoot })).toThrow();
    expect(() => createWorkspaces({ ...options, defaultPath: home })).toThrow();
    expect(() => createWorkspaces({ ...options, defaultPath: taskRoot })).toThrow();
    expect(scope.allowsThread(join(taskRoot, "chat-one", ".."))).toBe(false);
    expect(() => createWorkspaces({ ...options, configured: home })).toThrow();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
