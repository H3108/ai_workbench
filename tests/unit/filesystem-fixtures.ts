import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function canCreateFileSymlinks() {
  if (process.platform !== "win32") return true;
  const root = mkdtempSync(join(tmpdir(), "codex-webui-symlink-probe-"));
  try {
    const target = join(root, "file");
    writeFileSync(target, "");
    symlinkSync(target, join(root, "link"), "file");
    return true;
  } catch (error) {
    if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const supportsFileSymlinks = canCreateFileSymlinks();
export const directoryLinkType = process.platform === "win32" ? "junction" : "dir";
