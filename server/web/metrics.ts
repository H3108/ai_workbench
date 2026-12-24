import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, totalmem, loadavg } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";

export function createHttpMetrics() {
  const recent: number[] = [];
  let requests = 0, errors = 0, aborted = 0, responseBytes = 0;
  return {
    observe(req: IncomingMessage, res: ServerResponse, pathname: string) {
      if (pathname === "/api/events") return;
      const started = performance.now();
      res.once("finish", () => {
        requests++;
        if (res.statusCode >= 500) errors++;
        if (req.method !== "HEAD" && res.statusCode !== 304) {
          const length = Number(res.getHeader("content-length"));
          if (Number.isFinite(length) && length > 0) responseBytes += length;
        }
        if (recent.length >= 256) recent.shift();
        recent.push(performance.now() - started);
      });
      res.once("close", () => { if (!res.writableFinished) aborted++; });
    },
    read() {
      const sorted = [...recent].sort((a, b) => a - b);
      return {
        httpRequests: requests, httpErrors: errors, httpAborted: aborted, httpResponseBytes: responseBytes,
        httpSampleCount: sorted.length,
        httpP95Ms: sorted.length ? Math.round(sorted[Math.ceil(sorted.length * .95) - 1]) : null,
      };
    },
  };
}

function hostTimes() {
  let idle = 0, total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.nice + times.sys + times.irq;
  }
  return { idle, total };
}

export function createMetrics(path: string) {
  const delays: number[] = [];
  let tick = performance.now();
  setInterval(() => {
    const now = performance.now();
    delays.push(Math.max(0, now - tick - 1000));
    if (delays.length > 60) delays.shift();
    tick = now;
  }, 1000).unref();
  let host = hostTimes();
  let hostCpuPercent: number | null = null;
  let previous = process.cpuUsage();
  let last = performance.now();
  let cpuPercent = 0;
  let disk: Promise<{ diskFreeBytes: number; diskTotalBytes: number } | null> | undefined;
  let sampledAt = -Infinity;
  return async function sample(appServerPid?: number | null) {
    const now = performance.now();
    if (now - last >= 1000) {
      const next = hostTimes();
      if (next.total > host.total) {
        const fraction = 1 - (next.idle - host.idle) / (next.total - host.total);
        hostCpuPercent = Math.min(100, Math.max(0, Math.round(fraction * 1000) / 10));
      }
      host = next;
      const current = process.cpuUsage();
      cpuPercent =
        Math.round((current.user + current.system - previous.user - previous.system) / (now - last)) / 10;
      previous = current;
      last = now;
    }
    if (!disk || now - sampledAt >= 15000) {
      sampledAt = now;
      disk = statfs(path)
        .then((s) => ({ diskFreeBytes: s.bavail * s.bsize, diskTotalBytes: s.blocks * s.bsize }))
        .catch(() => null);
    }
    const { rss, heapUsed } = process.memoryUsage();
    const appServerRssBytes = process.platform === "linux" && appServerPid
      ? await readFile(`/proc/${appServerPid}/status`, "utf8").then(status => {
        const match = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
        return match ? Number(match[1]) * 1024 : null;
      }, () => null) : null;
    return {
      uptimeSeconds: Math.floor(process.uptime()),
      rssBytes: rss,
      appServerRssBytes,
      eventLoopDelayMaxMs: delays.length ? Math.round(Math.max(...delays)) : null,
      heapUsedBytes: heapUsed,
      cpuPercent,
      hostCpuPercent,
      hostFreeBytes: freemem(),
      hostTotalBytes: totalmem(),
      load1m: loadavg()[0],
      disk: await disk,
    };
  };
}
