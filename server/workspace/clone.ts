import { execFile } from "node:child_process";
import { mkdir, rmdir } from "node:fs/promises";
import { promisify } from "node:util";

const git = promisify(execFile);

export function publicRepository(input: unknown) {
  if (typeof input !== "string" || input.length > 512 ||
      !/^https:\/\/(github\.com|gitlab\.com|gitee\.com|bitbucket\.org)\/(?:[\w-][\w.-]*\/)+[\w-][\w.-]*\/?$/i.test(input)) {
    throw new Error("Enter a public HTTPS repository URL without credentials");
  }
  return input.replace(/\/$/, "");
}

export async function cloneRepository(input: unknown, destination: string) {
  const url = publicRepository(input);
  // Reserve the name before invoking Git. Never clone into an existing directory.
  await mkdir(destination);
  try {
    const empty = process.platform === "win32" ? "NUL" : "/dev/null";
    await git("git", [
      "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "core.hooksPath=" + empty,
      "clone", "--quiet", "--no-recurse-submodules", "--", url, ".",
    ], {
      cwd: destination, timeout: 120_000, windowsHide: true,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
        GIT_ALLOW_PROTOCOL: "https", GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: empty, GIT_CEILING_DIRECTORIES: destination,
      },
    });
  } catch {
    // Remove only an empty reservation. Never recursively delete files added during a clone.
    await rmdir(destination).catch(() => {});
    throw new Error("Clone failed. Check the public URL, server network and Git installation.");
  }
}
