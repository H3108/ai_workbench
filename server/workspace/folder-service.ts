import { realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

const byName = new Intl.Collator(undefined, { sensitivity: "base" });

function inside(path: string, root: string) {
  const child = relative(root, path);
  return child === "" || (child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child));
}

export function resolveBrowsePath(input = "~", allowedRoots = [homedir()], home = homedir()) {
  const expanded = input === "~" ? home : /^~[/\\]/.test(input) ? resolve(home, input.slice(2)) : resolve(input);
  const roots = allowedRoots.map((root) => resolve(root));
  if (!roots.some((root) => inside(expanded, root))) throw new Error("outside allowed roots");
  try {
    const canonical = realpathSync(expanded);
    const canonicalRoots = roots.map((root) => realpathSync(root));
    if (!canonicalRoots.some((root) => inside(canonical, root))) throw new Error("outside allowed roots");
  } catch (error) {
    if (error instanceof Error && error.message === "outside allowed roots") throw error;
    // Non-existent paths are handled by the caller's directory check.
  }
  return expanded;
}

export async function listFolders(input: string, allowedRoots = [resolve(input)], { includeFiles = false } = {}) {
  const path = resolveBrowsePath(input, allowedRoots);
  const roots = allowedRoots.map((root) => resolve(root));
  const entries = (await readdir(path, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || (includeFiles && entry.isFile())))
    .sort((a, b) => byName.compare(a.name, b.name));
  const toRow = (entry: import("node:fs").Dirent) => ({ name: entry.name, path: resolve(path, entry.name) });
  const folders = entries.filter((entry) => entry.isDirectory()).map(toRow);
  const candidate = resolve(path, "..");
  const parent = candidate !== path && roots.some((root) => inside(candidate, root)) ? candidate : null;
  return {
    path,
    parent,
    folders,
    ...(includeFiles && { files: entries.filter((entry) => entry.isFile()).map(toRow) }),
  };
}

export function defaultBrowseRoots(home = homedir()) {
  return [resolve(home)];
}

export function isDirectory(path: string) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
