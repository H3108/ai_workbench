import { availableParallelism, totalmem } from "node:os";
import { readFileSync } from "node:fs";
import { posix } from "node:path";

const mib = 1024 * 1024;

function cgroupDirectories(controller: string) {
  const paths = new Set<string>();
  if (process.platform !== 'linux') return paths;
  paths.add('/sys/fs/cgroup');
  paths.add('/sys/fs/cgroup/' + controller);
  try {
    for (const line of readFileSync('/proc/self/cgroup', 'utf8').trim().split('\n')) {
      const match = line.match(/^\d+:([^:]*):(\/.*)$/);
      if (!match || (match[1] && !match[1].split(',').includes(controller))) continue;
      const root = match[1] ? '/sys/fs/cgroup/' + controller : '/sys/fs/cgroup';
      let group = posix.normalize(match[2]);
      while (group !== '/') {
        paths.add(posix.join(root, group));
        group = posix.dirname(group);
      }
    }
  } catch {}
  return paths;
}
const memoryGroups = cgroupDirectories('memory');
let limitedMemoryGroup: { path: string; usage: string; limit: number } | undefined;

function memoryLimit() {
  const override = Number(process.env.AI_WORKBENCH_MEMORY_LIMIT_MB);
  if (Number.isFinite(override) && override > 0) return override * mib;
  let limit = totalmem();
  if (process.platform === "linux") {
    for (const path of memoryGroups) {
      for (const [filename, usage] of [['memory.max', 'memory.current'], ['memory.limit_in_bytes', 'memory.usage_in_bytes']]) {
        try {
          const value = Number(readFileSync(posix.join(path, filename), 'utf8').trim());
          if (Number.isFinite(value) && value > 0 && value < limit) {
            limit = value;
            limitedMemoryGroup = { path, usage, limit };
          }
        } catch {}
      }
    }
  }
  return limit;
}

function cpuLimit() {
  const override = Number(process.env.AI_WORKBENCH_CPU_LIMIT);
  let count = Math.max(1, availableParallelism());
  if (Number.isFinite(override) && override > 0) count = Math.min(count, override);
  for (const path of cgroupDirectories('cpu')) {
    try {
      const [quota, period] = readFileSync(posix.join(path, 'cpu.max'), 'utf8').trim().split(/\s+/).map(Number);
      if (quota > 0 && period > 0) count = Math.min(count, quota / period);
    } catch {}
    try {
      const quota = Number(readFileSync(posix.join(path, 'cpu.cfs_quota_us'), 'utf8'));
      const period = Number(readFileSync(posix.join(path, 'cpu.cfs_period_us'), 'utf8'));
      if (quota > 0 && period > 0) count = Math.min(count, quota / period);
    } catch {}
  }
  return count;
}

export function limitsForMemory(bytes: number, cpuCores = cpuLimit()) {
  const small = bytes <= 1536 * mib;
  const medium = !small && bytes <= 3072 * mib;
  return {
    memoryLimitBytes: bytes,
    cpuCores,
    rpcConcurrent: Math.min(small ? 8 : medium ? 16 : 32, Math.max(4, Math.ceil(cpuCores * 8))),
    rpcQueue: small ? 32 : medium ? 64 : 128,
    terminalSessions: small ? 4 : medium ? 8 : 16,
    liveSessionEntries: small ? 12 : medium ? 24 : 64,
    liveSessionBytes: (small ? 8 : medium ? 16 : 32) * mib,
    snapshotBytes: (small ? 4 : 8) * mib,
    thumbnailBytes: (small ? 2 : medium ? 4 : 8) * mib,
    thumbnailConcurrent: small || cpuCores < 2 ? 1 : 2,
  };
}

export const resourceLimits = limitsForMemory(memoryLimit());

export function effectiveMemoryUsage(rssBytes: number, appServerRssBytes: number | null, hostFreeBytes: number, hostTotalBytes: number) {
  if (limitedMemoryGroup) {
    try {
      const bytes = Number(readFileSync(posix.join(limitedMemoryGroup.path, limitedMemoryGroup.usage), 'utf8'));
      if (Number.isFinite(bytes) && bytes >= 0) return Math.min(1, bytes / limitedMemoryGroup.limit);
    } catch {}
  }
  if (process.env.AI_WORKBENCH_MEMORY_LIMIT_MB) return Math.min(1, (rssBytes + (appServerRssBytes ?? 0)) / resourceLimits.memoryLimitBytes);
  return Math.min(1, Math.max(0, 1 - hostFreeBytes / hostTotalBytes));
}
