import { readdir, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { resourceLimits } from "../workbench/resource-limits";

const skippedDirectories = new Set(["node_modules", "dist", "build", "coverage", "vendor"]);
const maxEntries = 150_000;
const indexLifetimeMs = 10000;
const maxCachedWorkspaces = 8;
const maxCachedEntries = resourceLimits.memoryLimitBytes <= 1536 * 1024 ** 2 ? maxEntries : 300_000;
type SearchEntry = { path: string; normalized: string; name: string; kind: "folder" | "file" };
const indexes = new Map<string, { expires: number; entries: Promise<SearchEntry[]>; count: number }>();
let scanning = Promise.resolve();
let queuedScans = 0;

export function trimFileSearchCache() {
  for (const [key, entry] of indexes) if (entry.expires !== Infinity) indexes.delete(key);
}

function isInside(path: string, root: string) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function rank(name: string, needle: string) {
  if (name === needle) return 0;
  if (name.startsWith(needle)) return 1;
  if (name.includes(needle)) return 2;
  return 3;
}

export async function searchWorkspaceFiles(
  root: string,
  query: string,
  options: { allowedRoots?: string[]; limit?: number } = {},
) {
  const allowedRoots = options.allowedRoots || [];
  const limit = Math.max(1, Math.min(options.limit || 30, 100));
  const needle = String(query || "")
    .trim()
    .toLowerCase();
  if (!needle) return [];
  const workspace = await realpath(resolve(root));
  const boundaries = await Promise.all(allowedRoots.map((path) => realpath(resolve(path))));
  if (boundaries.length && !boundaries.some((boundary) => isInside(workspace, boundary))) {
    throw new Error("Workspace path is outside allowed roots");
  }

  const entries = await workspaceIndex(workspace);
  const matches = entries.filter(entry => entry.normalized.includes(needle))
    .map(entry => ({ ...entry, rank: rank(entry.name, needle) }));
  matches.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return matches.slice(0, limit).map(({ path, kind }) => ({ path, kind }));
}

function workspaceIndex(workspace: string) {
  const cached = indexes.get(workspace);
  if (cached && cached.expires > Date.now()) {
    indexes.delete(workspace);
    indexes.set(workspace, cached);
    return cached.entries;
  }
  if (queuedScans >= maxCachedWorkspaces) throw new Error("File search is busy. Please retry.");
  queuedScans++;
  const entries = scanning.then(() => scanWorkspace(workspace));
  scanning = entries.then(() => {}, () => {});
  const entry = { expires: Infinity, entries, count: 0 };
  indexes.delete(workspace);
  indexes.set(workspace, entry);
  void entry.entries.then(results => {
    entry.expires = Date.now() + indexLifetimeMs;
    entry.count = results.length;
    let count = [...indexes.values()].reduce((sum, index) => sum + index.count, 0);
    for (const [key, index] of indexes) {
      if (count <= maxCachedEntries && indexes.size <= maxCachedWorkspaces) break;
      if (key === workspace || index.expires === Infinity) continue;
      indexes.delete(key);
      count -= index.count;
    }
  }, () => {
    if (indexes.get(workspace) === entry) indexes.delete(workspace);
  }).finally(() => { queuedScans--; });
  return entry.entries;
}

async function scanWorkspace(workspace: string): Promise<SearchEntry[]> {
  // Dirent names are single path components. Build portable relative paths once.
  const queue = [""];
  const results: SearchEntry[] = [];
  let visited = 0;
  for (let i = 0; i < queue.length && visited < maxEntries; i++) {
    const directory = queue[i];
    let entries;
    try {
      entries = await readdir(resolve(workspace, directory), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const folder = entry.isDirectory();
      if (folder ? entry.name.startsWith(".") || skippedDirectories.has(entry.name) : !entry.isFile()) continue;
      if (++visited > maxEntries) break;
      const path = directory ? directory + "/" + entry.name : entry.name;
      if (folder) queue.push(path);
      results.push({ path, normalized: path.toLowerCase(), name: entry.name.toLowerCase(), kind: folder ? "folder" : "file" });
    }
  }
  return results;
}
