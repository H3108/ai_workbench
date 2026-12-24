import { openDatabase } from '../operations/database';
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, relative, isAbsolute } from 'node:path';

const day = 24 * 60 * 60 * 1000;
type Attachment = { path: string; expires: number; retained: number };

export function createAttachmentLifecycle(databasePath: string, root: string, now = Date.now) {
  const db = openDatabase(databasePath);
  db.exec('CREATE TABLE IF NOT EXISTS attachments (path TEXT PRIMARY KEY, expires INTEGER NOT NULL, retained INTEGER NOT NULL DEFAULT 0)');
  db.exec('CREATE TABLE IF NOT EXISTS upload_sessions (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, size INTEGER NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS attachments_expiry ON attachments(retained, expires)');
  if (!db.query<{name: string}, []>('PRAGMA table_info(upload_sessions)').all().some(column => column.name === 'kind'))
    db.exec("ALTER TABLE upload_sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'file'");
  const pending = db.query<Attachment, []>('SELECT * FROM attachments WHERE retained = 0');
  const expired = db.query<Attachment, [number]>('SELECT * FROM attachments WHERE retained=0 AND expires<=? ORDER BY expires LIMIT 200');

  function register(path: string) {
    db.run('INSERT INTO attachments (path, expires) VALUES (?, ?)', [path, now() + 7 * day]);
  }
  function touch(path: unknown, discarded = false) {
    if (typeof path !== 'string') return;
    db.run('UPDATE attachments SET expires = ? WHERE path = ? AND retained = 0', [now() + (discarded ? day : 7 * day), path]);
  }
  const registerUpload = db.transaction((id: string, path: string, size: number, kind = 'file') => {
    register(path);
    touch(path, true);
    db.run('INSERT INTO upload_sessions (id, path, size, kind) VALUES (?, ?, ?, ?)', [id, path, size, kind]);
  });
  function upload(id: string) {
    return db.query<{path: string; size: number; kind: string}, [string]>('SELECT path, size, kind FROM upload_sessions WHERE id = ?').get(id);
  }
  function removeRecord(path: string) {
    db.transaction(() => {
      db.run('DELETE FROM upload_sessions WHERE path = ?', [path]);
      db.run('DELETE FROM attachments WHERE path = ?', [path]);
    })();
  }
  function retain(input: unknown) {
    if (!Array.isArray(input)) return;
    const content = JSON.stringify(input);
    for (const attachment of pending.all()) {
      // Native image paths and attached file/folder references are present in the input.
      const path = JSON.stringify(attachment.path).slice(1, -1);
      const quoted = JSON.stringify(JSON.stringify(attachment.path)).slice(2, -2);
      if (content.includes(path) || content.includes(quoted))
        db.run('UPDATE attachments SET retained = 1 WHERE path = ?', [attachment.path]);
    }
  }
  function collect() {
    for (const attachment of expired.all(now())) {
      const directory = dirname(attachment.path);
      try {
        const canonicalRoot = realpathSync(root);
        const target = realpathSync(directory);
        const rel = relative(canonicalRoot, target);
        if (dirname(target) !== canonicalRoot || !rel || rel.startsWith('..') || isAbsolute(rel) ||
            !basename(directory).startsWith('attachment-') || !lstatSync(directory).isDirectory()) continue;
        rmSync(target, { recursive: true, force: true });
        removeRecord(attachment.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') removeRecord(attachment.path);
      }
    }
  }
  collect();
  const timer = setInterval(collect, 60 * 60 * 1000);
  timer.unref();
  return { register, registerUpload, upload, touch, retain, collect, close() { clearInterval(timer); db.close(); } };
}
