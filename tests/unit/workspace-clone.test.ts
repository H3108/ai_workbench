import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneRepository, publicRepository } from "../../server/workspace/clone";

test("repository cloning accepts public HTTPS projects and rejects credentials and local paths", () => {
  expect(publicRepository("https://github.com/example/project.git/")).toBe("https://github.com/example/project.git");
  expect(publicRepository("https://gitlab.com/example/team/project")).toBe("https://gitlab.com/example/team/project");
  for (const input of ["file:///tmp/project", "https://github.com/../project", "--help", "https://example.org/a/b",
    "https://name:token@github.com/a/b", "https://github.com/a/b?token=test", "https://github.com@localhost/a/b"]) {
    expect(() => publicRepository(input)).toThrow();
  }
});

test("a clone cannot overwrite an existing directory", async () => {
  const folder = mkdtempSync(join(tmpdir(), "clone-existing-"));
  try {
    const file = join(folder, "notes.txt");
    writeFileSync(file, "keep");
    await expect(cloneRepository("https://github.com/example/project.git", folder)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(file, "utf8")).toBe("keep");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
