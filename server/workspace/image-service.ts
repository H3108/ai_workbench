import { statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveFileWithinRoots } from "./file-service";

export const LOCAL_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

const IMAGE_TYPES = new Map([
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

function expandImagePath(value: unknown, home: string) {
  const input = String(value || "").trim();
  if (!input || input.length > 8192 || input.includes("\0")) throw new Error("Invalid image path");
  if (/^file:/i.test(input)) return fileURLToPath(input);
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return resolve(home, input.slice(2));
  return input;
}

export function resolveLocalImage(
  input: unknown,
  {
    cwd = process.cwd(),
    home = process.env.HOME || process.cwd(),
    allowedRoots = [home],
    maxBytes = LOCAL_IMAGE_MAX_BYTES,
  }: { cwd?: string; home?: string; allowedRoots?: string[]; maxBytes?: number } = {},
) {
  const path = resolveFileWithinRoots(expandImagePath(input, home), cwd, allowedRoots, 'image');
  const contentType = IMAGE_TYPES.get(extname(path).toLowerCase());
  if (!contentType) throw new Error("Unsupported image type");
  const {size, mtime} = statSync(path);
  if (size > maxBytes) throw new Error("Image is too large");

  return { path, contentType, size, mtime, filename: basename(path) };
}
