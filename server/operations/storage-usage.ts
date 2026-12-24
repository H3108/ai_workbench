import { lstat, opendir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const databaseFiles = ['schedules.sqlite', 'im/im.sqlite', 'accounts/accounts.sqlite', 'submissions.sqlite', 'attachments.sqlite', 'runtime.sqlite'];

export function createStorageUsage(state: string, codexHome: string, attachments: string, now = Date.now) {
  let cached: { at: number; attachments: number; sessions: number; databases: number; logs: number; partial: boolean } | null = null;
  let scanning = false;
  let lastStarted = -Infinity;
  async function scan() {
    let partial = false;
    let remaining = 100_000;
    const deadline = performance.now() + 15_000;
    async function size(path: string): Promise<number> {
      if (remaining-- <= 0 || performance.now() > deadline) { partial = true; return 0; }
      try {
        const info = await lstat(path);
        if (info.isSymbolicLink()) return 0;
        if (info.isFile()) return info.size;
        if (!info.isDirectory()) return 0;
        let total = 0;
        const dir = await opendir(path);
        for await (const entry of dir) {
          if (remaining <= 0 || performance.now() > deadline) { partial = true; break; }
          total += await size(join(path, entry.name));
        }
        return total;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') partial = true;
        return 0;
      }
    }
    async function sum(paths: string[]) {
      let total = 0;
      for (const path of new Set(paths)) total += await size(path);
      return total;
    }
    // Measure short, known database paths first so a large attachment tree cannot hide them.
    const ownDatabases = await readdir(codexHome).catch(() => []);
    const databases = await sum([
      ...databaseFiles.flatMap(file => ['', '-wal', '-shm'].map(suffix => join(state, file + suffix))),
      ...ownDatabases.filter(name => /\.sqlite(?:3)?(?:-wal|-shm)?$/.test(name)).map(name => join(codexHome, name)),
    ]);
    const logs = await sum([join(state, 'logs'), join(state, 'log'), join(codexHome, 'logs'), join(codexHome, 'log')]);
    const sessions = await sum([join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]);
    const attachmentBytes = await size(attachments);
    cached = { at: now(), attachments: attachmentBytes, sessions, databases, logs, partial };
  }
  return function read() {
    if (!scanning && now() - lastStarted >= 300_000) {
      scanning = true;
      lastStarted = now();
      void scan().finally(() => { scanning = false; });
    }
    return cached;
  };
}
