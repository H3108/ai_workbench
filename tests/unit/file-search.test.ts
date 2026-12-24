import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchWorkspaceFiles } from "../../server/workspace/file-search.ts";
import { directoryLinkType } from "./filesystem-fixtures";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "codex-webui-files-"));
  roots.push(root);
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules", "hidden"), { recursive: true });
  await mkdir(join(root, ".git"), { recursive: true });
  await writeFile(join(root, "package.json"), "{}");
  await writeFile(join(root, "src", "package-helper.ts"), "export {};");
  await writeFile(join(root, "node_modules", "hidden", "package.json"), "{}");
  await writeFile(join(root, ".git", "config"), "secret");
  return root;
}

describe("workspace file mention search", () => {
  test("returns matching relative files while skipping generated and hidden directories", async () => {
    const root = await fixture();
    expect(await searchWorkspaceFiles(root, "pack", { allowedRoots: [root] })).toEqual([
      { path: "package.json", kind: "file" },
      { path: "src/package-helper.ts", kind: "file" },
    ]);
  });

  test("ranks exact names before prefixes, infixes and directory matches before applying the limit", async () => {
    const root = await fixture();
    await mkdir(join(root, "pack-dir"));
    await writeFile(join(root, "pack-dir", "x"), "");
    await writeFile(join(root, "src", "pack"), "");
    await writeFile(join(root, "a-pack"), "");
    const items = await searchWorkspaceFiles(root, " PaCK ", { allowedRoots: [root], limit: 5 });
    expect(items.map(item => item.path)).toEqual(["src/pack", "pack-dir", "package.json", "src/package-helper.ts", "a-pack"]);
    expect(items[1].kind).toBe("folder");
    expect(await searchWorkspaceFiles(root, "pack-dir/x")).toEqual([{ path: "pack-dir/x", kind: "file" }]);
  });

  test("rejects roots outside the configured boundary", async () => {
    const root = await fixture();
    await expect(searchWorkspaceFiles(tmpdir(), "pack", { allowedRoots: [root] })).rejects.toThrow("outside allowed roots");
  });

  test("does not follow symlinks outside the workspace", async () => {
    const root = await fixture();
    const outside = await mkdtemp(join(tmpdir(), "codex-webui-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "package-secret.txt"), "secret");
    await symlink(outside, join(root, "external"), directoryLinkType);
    const paths = (await searchWorkspaceFiles(root, "package", { allowedRoots: [root] })).map(item => item.path);
    expect(paths).not.toContain("external/package-secret.txt");
  });

  test("finds files beyond the former 5000-entry scan limit", async () => {
    const root = await fixture();
    await mkdir(join(root, "large"));
    for (let start = 0; start < 5100; start += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, index) =>
        writeFile(join(root, "large", `entry-${String(start + index).padStart(5, "0")}.txt`), "")));
    }
    await writeFile(join(root, "large", "zz-search-target.txt"), "");
    expect(await searchWorkspaceFiles(root, "zz-search-target")).toEqual([{ path: "large/zz-search-target.txt", kind: "file" }]);
  }, 30000);
});
