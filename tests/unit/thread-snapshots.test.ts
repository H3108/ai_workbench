import { expect, test } from "bun:test";
import { createThreadSnapshots } from "../../server/codex/thread-snapshots";

test("repeated and concurrent snapshot reads reuse the same App Server result until invalidated", async () => {
  let calls = 0;
  const dependencies = {
    request: async () => ({ data: [{ id: "turn", status: "completed", items: [{ id: "output", text: "x".repeat(1000000) }] }] }),
    threads: { get: () => ({ path: null }), read: async () => ({ path: null }) },
    recorder: { recordReviewDiffsFromRpc: () => { calls++; } },
    sessionsRoot: () => process.cwd(),
  } as unknown as Parameters<typeof createThreadSnapshots>[0];
  const snapshots = createThreadSnapshots(dependencies);
  const first = await snapshots.readThreadSnapshot("thread", undefined);
  const repeated = await Promise.all(Array.from({ length: 50 }, () => snapshots.readThreadSnapshot("thread", first.revision)));
  expect(calls).toBe(1);
  expect(repeated.every(result => "unchanged" in result && result.unchanged)).toBe(true);
  snapshots.invalidate("thread");
  await snapshots.readThreadSnapshot("thread", first.revision);
  expect(calls).toBe(2);
});
