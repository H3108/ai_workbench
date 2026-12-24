import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const LOCAL_FILE_MAX_BYTES = 512 * 1024 * 1024;

const inside = (candidate: string, root: string) =>
  candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

function canonicalRoots(roots: string[]) {
  const result: string[] = [];
  for (const root of roots || []) {
    try {
      const canonical = realpathSync(resolve(root));
      if (!result.includes(canonical)) result.push(canonical);
    } catch {
      /* Ignore unavailable roots. */
    }
  }
  return result;
}

export function resolveFileWithinRoots(expanded: string, cwd: string, allowedRoots: string[], kind: 'file' | 'image') {
  const candidate = resolve(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
  const roots = canonicalRoots(allowedRoots);
  if (!roots.length) throw new Error(`No ${kind} roots are available`);

  const label = kind === 'image' ? 'Image' : 'File';
  const metadata = lstatSync(candidate);
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error(`${label} not found`);
  const path = realpathSync(candidate);
  if (!roots.some(root => inside(path, root))) throw new Error(`${label} is outside allowed roots`);
  return path;
}

function decodePath(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function expandFilePath(value: unknown, home: string) {
  const input = String(value || "").trim();
  if (!input || input.length > 8192 || input.includes("\0")) throw new Error("Invalid file path");
  if (/^file:/i.test(input)) return fileURLToPath(input);
  if (/^sandbox:/i.test(input)) return decodePath(input.replace(/^sandbox:/i, ""));
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return resolve(home, decodePath(input.slice(2)));
  return decodePath(input);
}

export function resolveLocalFile(
  input: unknown,
  {
    cwd = process.cwd(),
    home = process.env.HOME || process.cwd(),
    allowedRoots = [home],
    maxBytes = LOCAL_FILE_MAX_BYTES,
  }: { cwd?: string; home?: string; allowedRoots?: string[]; maxBytes?: number } = {},
) {
  const path = resolveFileWithinRoots(expandFilePath(input, home), cwd, allowedRoots, 'file');
  const {size, mtime} = statSync(path);
  if (size > maxBytes) throw new Error("File is too large");
  return { path, size, mtime, filename: basename(path) };
}
