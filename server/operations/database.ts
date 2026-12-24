import { Database } from 'bun:sqlite';

export function openDatabase(path: string) {
  const db = new Database(path);
  db.exec('PRAGMA busy_timeout=5000');
  // Incremental reclamation can be configured without rewriting a new database.
  if (!db.query('SELECT 1 FROM sqlite_master LIMIT 1').get()) db.exec('PRAGMA auto_vacuum=INCREMENTAL');
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000; PRAGMA journal_size_limit=4194304');
  return db;
}
