import type { Database } from "bun:sqlite";
import type { Monitoring, MetricPoint, TaskCounts } from "../../shared/operations";
import { logFailure } from "../diagnostics";

type Sample = Omit<Monitoring, "series" | "at" | "counts">;
const hour = 3600000;
const percent = (free: number, total: number) => Math.round((1 - free / total) * 1000) / 10;
export function createMonitor(
  db: Database,
  sample: () => Promise<Sample>,
  counts: () => TaskCounts,
  now = Date.now,
) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS metrics(at INTEGER PRIMARY KEY, cpu REAL, memory REAL NOT NULL,disk REAL,tasks INTEGER NOT NULL)",
  );
  if (!db.query<{name: string}, []>("PRAGMA table_info(metrics)").all().some(column => column.name === "rssBytes"))
    db.exec("ALTER TABLE metrics ADD COLUMN rssBytes INTEGER");
  let closed = false;
  let cached: Monitoring | undefined;
  let sampling: Promise<Monitoring> | undefined;
  function snapshot(): Promise<Monitoring> {
    if (closed) return Promise.reject(new Error("Closed"));
    if (sampling) return sampling;
    const at = now();
    if (cached && at >= cached.at && at - cached.at < 1000) return Promise.resolve(cached);
    // Slow filesystem probes must not fan out into another probe on every refresh.
    sampling = sample().then(data => {
      if (closed) throw new Error("Closed");
      cached = { ...data, at, counts: counts(), series: [] };
      return cached;
    }).finally(() => { sampling = undefined; });
    return sampling;
  }
  async function record() {
    const m = await snapshot();
    if (closed) return;
    db.run("INSERT OR REPLACE INTO metrics(at,cpu,memory,disk,tasks,rssBytes) VALUES(?,?,?,?,?,?)", [
      Math.floor(m.at / 60000) * 60000,
      m.hostCpuPercent,
      percent(m.hostFreeBytes, m.hostTotalBytes),
      m.disk?.diskTotalBytes ? percent(m.disk.diskFreeBytes, m.disk.diskTotalBytes) : null,
      m.counts.active,
      m.rssBytes,
    ]);
    db.run("DELETE FROM metrics WHERE at<?", [m.at - 168 * hour]);
    trends.clear();
  }
  const save = () =>
    void record().catch((e) => {
      if (!closed) logFailure("monitor", e);
    });
  const timer = setInterval(save, 60000);
  const first = setTimeout(save, 1200);
  first.unref();
  timer.unref();
  const trends = new Map<number, { bucket: number; points: MetricPoint[] }>();
  return {
    record,
    async read(hours: number): Promise<Monitoring> {
      const data = await snapshot();
      const range = [24, 168].includes(hours) ? hours : 1;
      const width = range === 1 ? 60000 : range === 24 ? 600000 : hour;
      const bucket = Math.floor(data.at / 60000);
      const cachedSeries = trends.get(range);
      if (cachedSeries?.bucket === bucket) return { ...data, series: cachedSeries.points };
      const series = db
        .query<MetricPoint, [number, number]>(
          `SELECT MAX(at) at,round(avg(cpu),1) cpu,
      round(avg(memory),1) memory, round(avg(disk),1) disk,max(tasks) tasks,max(rssBytes) rssBytes FROM metrics
      WHERE at>=? GROUP BY CAST(metrics.at/? AS INTEGER) ORDER BY metrics.at`,
        )
        .all(data.at - range * hour, width);
      trends.set(range, { bucket, points: series });
      return { ...data, series };
    },
    close() {
      closed = true;
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
