import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { isDirectory, resolveBrowsePath } from "./folder-service.ts";

const run = promisify(execFile);

export async function readWorkspaceContext(input: string, allowedRoots: string[]) {
  const cwd = resolveBrowsePath(input, allowedRoots);
  if (!isDirectory(cwd)) throw new Error("Directory not found");
  let branch = "No branch";
  try {
    const { stdout } = await run("git", ["branch", "--show-current"], {
      cwd,
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
    });
    branch = stdout.trim() || branch;
  } catch {
    /* Non-git workspaces use the native empty-state label. */
  }
  return { cwd, project: basename(cwd) || cwd, environment: "Local", branch };
}
