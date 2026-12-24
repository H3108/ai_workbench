import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImStore } from "../../server/im/store";
import { createHistory } from "../../server/operations/history";

for (const size of [10000, 100000]) {
  const dir = mkdtempSync(join(tmpdir(), "workbench-volume-"));
  const im = new ImStore(join(dir, "im"));
  const history = createHistory(dir, {
    defaultCwd: "project", directory: cwd => String(cwd), connected: () => false,
    execute: async () => ({}), cancelIm: () => {},
  });
  try {
    const now = Date.now();
    const seed = performance.now();
    history.db.exec(`
      BEGIN;
      CREATE TEMP TABLE seed AS WITH RECURSIVE rows(n) AS (
        SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<${size}
      ) SELECT n, 'thread-'||((n-1)/5) AS thread, ${now}-n*1000 AS at,
        CASE WHEN n%997=0 THEN '目标关键词' ELSE '检查环境' END || n AS prompt FROM rows;
      INSERT INTO runs(id,source,cwd,prompt,threadId,turnId,status,result,createdAt)
        SELECT 'run-'||n,'web','project',prompt,thread,n,'completed','已检查环境，执行结束。',at FROM seed WHERE n%2=0;
      INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,cwd,prompt,threadId,turnId,status,result,createdAt)
        SELECT 'feishu','g','c','direct','u','project',prompt,thread,n,'completed','已检查环境，执行结束。',at FROM seed WHERE n%2=1;
      DROP TABLE seed;
      COMMIT;
    `);
    console.log(size, "seed ms", Math.round(performance.now() - seed));
    for (const [name, query] of [["first", ""], ["repeat", ""], ["deep", "offset=" + (size / 5 - 20)],
      ["search", "q=目标关键词"], ["short", "q=目标"]]) {
      const start = performance.now();
      const page = history.list(new URLSearchParams("view=conversations&range=recent&summary=1&" + query));
      const ms = performance.now() - start;
      assert.equal(page.tasks.length, Math.min(20, query.startsWith("q") ? Math.floor(size / 997) : size / 5));
      assert.equal(page.tasks[0].conversation?.count, 5);
      console.log(size, name, ms.toFixed(1), "ms", Buffer.byteLength(JSON.stringify(page)), "bytes");
    }
  } finally {
    history.close();
    im.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
