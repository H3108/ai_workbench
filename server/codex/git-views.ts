import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { lstat } from "node:fs/promises";

const execGit = promisify(execFile);

export function createGitViews(cwd: string) {
  async function read(...args: string[]) {
    const {stdout} = await execGit("git", args, {
      cwd, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  }

  async function inRepository() {
    try { return (await read("rev-parse", "--is-inside-work-tree")).trim() === "true"; }
    catch { return false; }
  }

  async function reviewTarget(input: unknown) {
    if (!await inRepository()) throw new Error("The workspace is not a Git repository");
    const target = input as { type?: unknown; branch?: unknown; sha?: unknown } | undefined;
    if (!target || target.type === "uncommittedChanges") return { type: "uncommittedChanges" };
    if (target.type === "commit" && typeof target.sha === "string" && /^[a-f0-9]{4,64}$/i.test(target.sha)) {
      const sha = (await read("rev-parse", "--verify", "--end-of-options", target.sha + "^{commit}")).trim();
      return { type: "commit", sha, title: null };
    }
    if (target.type === "baseBranch" && typeof target.branch === "string" && !target.branch.startsWith("-") &&
        !target.branch.startsWith("refs/") && target.branch.length <= 250) {
      const branch = target.branch;
      await read("check-ref-format", "refs/heads/" + branch);
      for (const prefix of ["refs/heads/", "refs/remotes/"]) {
        try {
          await read("show-ref", "--verify", "--", prefix + branch);
          return { type: "baseBranch", branch };
        } catch {
          // Try the next ref namespace.
        }
      }
      throw new Error("Branch not found in this repository");
    }
    throw new Error("Invalid review target");
  }

  async function status() {
    if (!await inRepository()) return {files: [], repository: false};
    const output = await read("status", "--porcelain=v1", "-z", "--branch");
    const [branch, ...entries] = output.split("\0").filter(Boolean);
    const files: {title: string; description: string}[] = [];
    for (let i = 0; i < entries.length; i++) {
      const change = entries[i].slice(0, 2).trim();
      const title = entries[i].slice(3);
      const from = /[RC]/.test(change) ? entries[++i] : null;
      files.push({title, description: from ? `${change} · ${from}` : change});
    }
    return {files: files.slice(0, 100), branch: branch?.replace(/^## /, ""), repository: true, truncated: files.length > 100};
  }

  async function refs() {
    if (!await inRepository()) return { repository: false, branches: [], commits: [] };
    const [branches, commits] = await Promise.all([
      read("for-each-ref", "--format=%(refname)%09%(symref)", "refs/heads", "refs/remotes"),
      read("log", "-n", "50", "--format=%H%x09%s").catch(() => ""),
    ]);
    return {
      repository: true,
      branches: branches.trim().split("\n").filter(Boolean).map(line => {
        const [ref, symbolic] = line.trim().split("\t");
        const local = ref.startsWith("refs/heads/");
        return { name: ref.replace(/^refs\/(heads|remotes)\//, ""), local, symbolic: Boolean(symbolic) };
      }).filter(branch => !branch.symbolic),
      commits: commits.trim().split("\n").filter(Boolean).map(line => {
        const [sha, ...subject] = line.trim().split("\t");
        return { sha, subject: subject.join("\t") };
      }),
    };
  }

  async function action(operation: unknown, value: unknown) {
    if (!await inRepository()) throw new Error("The workspace is not a Git repository");
    if (operation === "stage") await read("add", "-A", "--", ".");
    else if (operation === "commit") {
      if (typeof value !== "string" || !value.trim() || value.length > 4000) throw new Error("Enter a commit message");
      await read("commit", "-m", value.trim());
    } else if (operation === "switch") {
      if (typeof value !== "string" || !(await refs()).branches.some(branch => branch.local && branch.name === value))
        throw new Error("Branch not found in this repository");
      await read("switch", "--no-guess", "--", value);
    } else if (operation === "pull" || operation === "push") {
      try {
        if (operation === "pull") await read("pull", "--ff-only");
        else await read("push");
      } catch {
        throw new Error(operation === "pull" ? "Git pull failed. Check the upstream, credentials and local changes." :
          "Git push failed. Check the upstream, credentials and remote branch.");
      }
    }
    else throw new Error("Invalid Git action");
    return status();
  }

  async function root() {
    if (!await inRepository()) throw new Error("The workspace is not a Git repository");
    return (await read("rev-parse", "--show-toplevel")).trim();
  }

  async function worktrees() {
    if (!await inRepository()) return {worktrees: [], repository: false};
    const output = await read("worktree", "list", "--porcelain", "-z");
    const worktrees = output.split("\0\0").filter(Boolean).map((entry, index) => {
      const lines = entry.split("\0");
      const path = lines.find(line => line.startsWith("worktree "))?.slice(9);
      const branch = lines.find(line => line.startsWith("branch refs/heads/"))?.slice(18);
      const child = path == null ? "" : relative(path, cwd);
      return {title: path, description: branch, detached: lines.includes("detached"),
        removable: index > 0 && (isAbsolute(child) || child === ".." || child.startsWith(".." + sep))};
    });
    return {worktrees, repository: true};
  }

  async function addWorktree(path: unknown, branch: unknown, directory: (path: string) => string, canSelect: (path: string) => boolean, parent?: unknown) {
    if (!await inRepository()) throw new Error("The workspace is not a Git repository");
    if (typeof path !== "string" || !path.trim() || path.includes("\0")) throw new Error("Enter a worktree path");
    if (typeof branch !== "string" || !branch.trim() || branch.startsWith("-")) throw new Error("Enter a branch name");
    await read("check-ref-format", "refs/heads/" + branch);
    if (parent != null && (typeof parent !== "string" || path !== basename(path) || path === "." || path === ".."))
      throw new Error("Enter a folder name for the selected parent");
    const requested = resolve(typeof parent === "string" ? directory(parent) : cwd, path);
    const destination = resolve(directory(dirname(requested)), basename(requested));
    if (!canSelect(destination)) throw new Error("Directory is outside allowed roots");
    const existing = await lstat(destination).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (existing) throw new Error("Choose a new folder for the worktree");
    const commonDir = (await read("rev-parse", "--path-format=absolute", "--git-common-dir")).trim();
    const child = relative(commonDir, destination);
    if (!child || (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep)))
      throw new Error("Choose a folder outside Git metadata");
    await read("worktree", "add", "-b", branch, "--", destination, "HEAD");
  }

  async function removeWorktree(path: string) {
    const {worktrees: entries} = await worktrees();
    const entry = entries.find(entry => entry.title && relative(entry.title, path) === "");
    if (!entry?.removable || !entry.title) throw new Error("Choose a linked worktree outside the current directory");
    await read("worktree", "remove", "--", entry.title);
  }

  return {status, refs, action, root, worktrees, reviewTarget, addWorktree, removeWorktree};
}
