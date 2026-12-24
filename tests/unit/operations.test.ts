import { test, expect, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { backup, verifySnapshot, restore, retain, backupInstance, verifyInstance, restoreInstance } from "../../scripts/backup";
import { restartDelay, logFailure } from "../../server/diagnostics";
import { createMetrics } from "../../server/web/metrics";
import { openDatabase } from '../../server/operations/database';
import { maintainDatabases } from '../../server/operations/database-maintenance';
import { createStorageUsage } from '../../server/operations/storage-usage';
import { ensureUploadSpace } from '../../server/workspace/storage-capacity';
import { limitsForMemory } from '../../server/workbench/resource-limits';

test("online WAL snapshots are consistent, verified and restore only to a new path", () => {
  const dir = mkdtempSync(join(tmpdir(), "awb-ops-"));
  const dbs: Database[] = [];
  try {
    for (const name of ["im", "accounts"]) {
      mkdirSync(join(dir, name));
      const db = new Database(join(dir, name, name + ".sqlite"));
      dbs.push(db);
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE probe(value TEXT); INSERT INTO probe VALUES('first')");
    }
    const root = join(dir, "snapshots");
    const first = backup(dir, root, new Date(1000));
    dbs[0].exec("UPDATE probe SET value='second'");
    const out = join(dir, "recovered");
    restore(first, out);
    const loaded = new Database(join(out, "im/im.sqlite"));
    dbs.push(loaded);
    expect(loaded.query("SELECT value FROM probe").get()).toEqual({ value: "first" });
    expect(() => restore(first, out)).toThrow("already exists");
    const second = backup(dir, root, new Date(2000));
    retain(root, 1);
    expect(existsSync(first)).toBe(false);
    verifySnapshot(second);
    writeFileSync(join(second, "checksums.json"), "{}");
    expect(() => restore(second, join(dir, "invalid"))).toThrow("checksum");
    expect(existsSync(join(dir, "invalid"))).toBe(false);
  } finally {
    for (const db of dbs) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("diagnostic events omit error contents and restarts back off", () => {
  const sink = spyOn(console, "error").mockImplementation(() => {});
  try {
    logFailure("agent", Object.assign(new Error("never-log-me"), { code: "ECONNRESET" }));
    const log = JSON.stringify(sink.mock.calls);
    expect(log).not.toContain("never-log-me");
    expect(log).toContain("ECONNRESET");
  } finally {
    sink.mockRestore();
  }
  expect([0, 1, 6, 10].map(restartDelay)).toEqual([1000, 2000, 30000, 30000]);
});
test("metrics include available disk space and CPU", async () => {
  const sample = createMetrics(tmpdir());
  const info = await sample();
  expect(info.disk?.diskTotalBytes).toBeGreaterThan(0);
  expect(info.cpuPercent).toBeGreaterThanOrEqual(0);
});

test("password-only deployments snapshot the IM database without requiring OAuth", () => {
  const dir = mkdtempSync(join(tmpdir(), "awb-password-"));
  try {
    mkdirSync(join(dir, "im"));
    const db = new Database(join(dir, "im/im.sqlite"));
    db.exec("CREATE TABLE probe(id INTEGER)");
    db.close();
    const snapshot = backup(dir, join(dir, "backups"));
    restore(snapshot, join(dir, "restore"));
    expect(existsSync(join(dir, "restore/im/im.sqlite"))).toBe(true);
    expect(existsSync(join(dir, "restore/accounts/accounts.sqlite"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linux instance archives verify, restore below a new root and reject an in-tree destination", async () => {
  if (process.platform !== "linux") return;
  const dir = mkdtempSync(join(tmpdir(), "awb-instance-"));
  try {
    const state = join(dir, "state");
    const environment = join(dir, "service.env");
    const backups = join(dir, "backups");
    mkdirSync(join(state, "codex"), { recursive: true });
    writeFileSync(join(state, "codex", "settings.json"), '{"safe":true}\n');
    writeFileSync(environment, "PASSWORD=fixture\n");
    const snapshot = backupInstance(state, backups, environment, [], new Date(1000));
    expect(verifyInstance(snapshot)).toBeUndefined();
    const restored = join(dir, "restored");
    restoreInstance(snapshot, restored);
    expect(await Bun.file(join(restored, "rootfs", state.slice(1), "codex", "settings.json")).text()).toContain('"safe":true');
    expect(() => backupInstance(state, state, environment, [])).toThrow("outside");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WAL maintenance preserves committed data and resource limits respect CPU capacity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awb-maintain-'));
  const db = openDatabase(join(dir, 'submissions.sqlite'));
  try {
    db.exec('CREATE TABLE test(value TEXT); INSERT INTO test VALUES (\'saved\')');
    expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(maintainDatabases(dir)).toBe(1);
    expect(db.query('SELECT value FROM test').get()).toEqual({ value: 'saved' });
    expect(limitsForMemory(1024 ** 3, 1).rpcConcurrent).toBe(8);
    expect(limitsForMemory(2 * 1024 ** 3, 2).rpcConcurrent).toBe(16);
    expect(limitsForMemory(8 * 1024 ** 3, 1).rpcConcurrent).toBe(8);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('storage categorization and insufficient disk recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'awb-storage-'));
  try {
    for (const name of ['attachments', 'codex/sessions', 'codex/log']) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, 'attachments/file'), 'abc');
    writeFileSync(join(dir, 'codex/sessions/rollout'), '12345');
    writeFileSync(join(dir, 'codex/log/log'), '1234');
    writeFileSync(join(dir, 'submissions.sqlite'), '12');
    const sample = createStorageUsage(dir, join(dir, 'codex'), join(dir, 'attachments'));
    expect(sample()).toBeNull();
    for (let attempt = 0; !sample() && attempt < 100; attempt++) await Bun.sleep(10);
    expect(sample()).toMatchObject({ attachments: 3, sessions: 5, logs: 4, databases: 2, partial: false });
    let free = 0;
    const volume = async () => ({ bavail: free, bsize: 4096 });
    await expect(ensureUploadSpace(dir, 100, volume)).rejects.toMatchObject({ code: 'ENOSPC' });
    free = 1;
    await expect(ensureUploadSpace(dir, 100, volume)).resolves.toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
