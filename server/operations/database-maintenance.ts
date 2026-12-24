import { Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { databaseFiles } from './storage-usage';

// Runs in a separate process so checkpoint or planner I/O cannot block requests.
export function maintainDatabases(state: string) {
  let optimized = 0;
  for (const file of databaseFiles) {
    const path = join(state, file);
    try { if (!lstatSync(path).isFile()) continue; }
    catch { continue; }
    const db = new Database(path, { create: false });
    try {
      db.exec('PRAGMA busy_timeout=250');
      db.query('PRAGMA wal_checkpoint(PASSIVE)').get();
      db.exec('PRAGMA optimize');
      const free = db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0;
      if (free >= 128) db.exec('PRAGMA incremental_vacuum(128)');
      optimized++;
    } catch { /* A busy database is retried during the next maintenance cycle. */ }
    finally { db.close(); }
  }
  return optimized;
}

if (import.meta.main) maintainDatabases(Bun.argv[2]);
