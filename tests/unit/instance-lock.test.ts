import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimWorkbenchInstance } from "../../server/workbench/instance-lock";

test("a second workbench cannot initialize the same state directory", () => {
  const directory = mkdtempSync(join(tmpdir(), "workbench-instance-"));
  try {
    const first = claimWorkbenchInstance(directory);
    try {
      expect(() => claimWorkbenchInstance(directory)).toThrow("A workbench is already using the state directory");
    } finally {
      first.close();
    }
    claimWorkbenchInstance(directory).close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
