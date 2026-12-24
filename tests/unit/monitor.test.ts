import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createMonitor } from "../../server/operations/monitor";

test("metrics share concurrent samples, aggregate history, expire after seven days", async () => {
  const db = new Database(":memory:");
  let now = 60000000,
    calls = 0;
  const monitor = createMonitor(
    db,
    async () => ({
      uptimeSeconds: ++calls,
      codexReady: true,
      codexRestarts: 0,
      modelState: "ready",
      bots: [{ platform: "feishu", state: "online", ownerBound: true }],
      pendingChecks: 0,
      webSockets: 0,
      eventStreams: 0,
      terminals: 1,
      hostCpuPercent: 11,
      cpuPercent: 1,
      hostFreeBytes: 30,
      hostTotalBytes: 100,
      rssBytes: 1,
      disk: null,
    }),
    () => ({ active: 2, approval: 0, queued: 0, failed: 0, completed: 0, cancelled: 0 }),
    () => now,
  );
  try {
    await Promise.all([monitor.record(), monitor.record(), monitor.read(1)]);
    expect(calls).toBe(1);
    now += 60000;
    await monitor.record();
    expect((await monitor.read(1)).series).toHaveLength(2);
    expect((await monitor.read(24)).series).toEqual([{ at: now, cpu: 11, memory: 70, disk: null, tasks: 2, rssBytes: 1 }]);
    now += 8 * 86400000;
    await monitor.record();
    expect(db.query("SELECT count(*) n FROM metrics").get()).toEqual({ n: 1 });
  } finally {
    monitor.close();
    db.close();
  }
});

test("slow sampling shares one request across time windows and failures can retry immediately", async () => {
  const db = new Database(":memory:");
  let now = 1000, calls = 0;
  const pending = Promise.withResolvers<never>();
  const monitor = createMonitor(db, () => {
    calls++;
    return calls === 1 ? pending.promise : Promise.reject(new Error("retry"));
  }, () => ({ active: 0, approval: 0, queued: 0, failed: 0, completed: 0, cancelled: 0 }), () => now);
  try {
    const first = monitor.read(1);
    now += 2000;
    const second = monitor.read(24);
    expect(calls).toBe(1);
    pending.reject(new Error("probe"));
    const responses = await Promise.allSettled([first, second]);
    expect(responses.map(result => result.status)).toEqual(["rejected", "rejected"]);
    await expect(monitor.read(1)).rejects.toThrow("retry");
    expect(calls).toBe(2);
  } finally {
    monitor.close();
    db.close();
  }
});
