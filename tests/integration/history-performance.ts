import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImStore } from "../../server/im/store";
import { createHistory } from "../../server/operations/history";
const root = mkdtempSync(join(tmpdir(), "history-benchmark-"));
const im = new ImStore(join(root, "im"), "project");
const h = createHistory(root, {
  directory: (c: any) => c,
  defaultCwd: "project",
  execute: async () => {},
  cancelIm: () => {},
  connected: () => false,
});
try {
  const run = h.db.query(
    "INSERT INTO runs(id,source,cwd,prompt,createdAt,status,threadId,turnId) VALUES(?,'web','project','test',?,'completed',?,'t')",
  );
  const now = Date.now();
  h.db.transaction(() => {
    for (let i = 0; i < 50000; i++) run.run("id" + i, now - i, "t-" + i);
  })();
  function bench(name: string, fn: () => unknown) {
    fn();
    let samples = [];
    for (let i = 0; i < 10; i++) {
      const t = performance.now();
      fn();
      samples.push(performance.now() - t);
    }
    console.log("50k", name, samples.sort((a, b) => a - b)[5].toFixed(3) + " ms");
  }
  bench("page", () => h.list(new URLSearchParams()));
  bench("recent", () => h.list(new URLSearchParams("range=recent")));
  bench("uncached counts", () => {
    h.db.run("UPDATE runs SET prompt='test' WHERE id='id2'");
    h.counts();
  });
  bench("cached counts", () => h.counts());
  bench("byID", () => h.detail("id10"));
  console.log(h.counts(), h.list(new URLSearchParams()).tasks.length);
} finally {
  h.close();
  im.close();
  rmSync(root, { recursive: true, force: true });
}
