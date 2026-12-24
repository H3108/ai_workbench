import { Database } from "bun:sqlite";
import { join } from "node:path";

export function claimWorkbenchInstance(directory: string) {
  // The open transaction holds an OS-backed lock for the server's lifetime, including on Windows.
  // Keep it in its own database so it does not block application reads and writes.
  const lock = new Database(join(directory, "instance-lock.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") {
      throw new Error(`A workbench is already using the state directory at ${directory}`, { cause: error });
    }
    throw error;
  }
  return lock;
}
