import { openDatabase } from "./database";
import { join } from "node:path";

export const activeRunStatuses = "('running','approval','cancelling')";

export function openHistoryDatabase(stateDir: string) {
  const db = openDatabase(join(stateDir, "schedules.sqlite"));
  db.run("ATTACH DATABASE ? AS im", [join(stateDir, "im", "im.sqlite")]);
  // IM retains its own queue and cancellation state. Only project task columns into the view.
  db.exec(`
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS runs(
      id TEXT PRIMARY KEY,source TEXT NOT NULL,cwd TEXT NOT NULL,prompt TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',scheduleId TEXT,threadId TEXT,turnId TEXT,
      status TEXT NOT NULL,result TEXT NOT NULL DEFAULT '',createdAt INTEGER NOT NULL,finishedAt INTEGER,
      UNIQUE(threadId,turnId));
    CREATE INDEX IF NOT EXISTS runs_project ON runs(cwd);
    CREATE INDEX IF NOT EXISTS runs_page ON runs(createdAt DESC,id DESC,cwd);
    CREATE INDEX IF NOT EXISTS runs_stats ON runs(cwd,status,createdAt);
    DROP INDEX IF EXISTS runs_time;
    CREATE INDEX IF NOT EXISTS runs_status ON runs(status,createdAt);
    CREATE INDEX IF NOT EXISTS runs_schedule ON runs(scheduleId,createdAt);
    UPDATE runs SET status='running' WHERE status='approval';

    CREATE TABLE IF NOT EXISTS recovery(id TEXT PRIMARY KEY, failures INTEGER NOT NULL, checkedAt INTEGER NOT NULL);
    CREATE TEMP VIEW history AS SELECT runs.*,coalesce(recovery.failures,0) AS failures,recovery.checkedAt FROM runs LEFT JOIN recovery USING(id) UNION ALL
      SELECT 'im-'||id, platform, cwd, prompt,'',NULL,
        threadId,turnId,status,result,createdAt,NULL,0,NULL FROM im.tasks WHERE cwd IS NOT NULL;
  `);

  return db;
}
