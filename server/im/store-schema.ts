import type { Database } from "bun:sqlite";

export function initializeImSchema(db: Database) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS bots (platform TEXT PRIMARY KEY, generation TEXT UNIQUE NOT NULL,
      appId TEXT NOT NULL, secret TEXT NOT NULL, ownerId TEXT);
    CREATE TABLE IF NOT EXISTS pairing (generation TEXT PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS chat_groups (generation TEXT NOT NULL, chatId TEXT NOT NULL, label TEXT NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(generation, chatId));
    CREATE TABLE IF NOT EXISTS chat_projects (generation TEXT NOT NULL, chatId TEXT NOT NULL, kind TEXT NOT NULL,
      cwd TEXT NOT NULL, PRIMARY KEY(generation,chatId,kind));
    CREATE TABLE IF NOT EXISTS subscriptions (generation TEXT NOT NULL, chatId TEXT NOT NULL, kind TEXT NOT NULL,
      senderId TEXT NOT NULL, PRIMARY KEY(generation,chatId,kind));
    CREATE TABLE IF NOT EXISTS notice_receipts (eventId TEXT PRIMARY KEY, createdAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts (generation TEXT NOT NULL, eventId TEXT NOT NULL, receivedAt INTEGER NOT NULL,
      PRIMARY KEY(generation, eventId));
    CREATE INDEX IF NOT EXISTS receipt_time ON receipts(receivedAt);
    CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, generation TEXT NOT NULL,
      chatId TEXT NOT NULL, kind TEXT NOT NULL, senderId TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
      threadId TEXT, turnId TEXT, result TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL, cwd TEXT, continuationId INTEGER, attachment TEXT);
    CREATE INDEX IF NOT EXISTS tasks_status_id ON tasks(status, id);
    CREATE TABLE IF NOT EXISTS outbox (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL, generation TEXT NOT NULL, chatId TEXT NOT NULL, kind TEXT NOT NULL, senderId TEXT NOT NULL,
      text TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0, nextAttempt INTEGER NOT NULL, link TEXT);
    CREATE INDEX IF NOT EXISTS outbox_chat ON outbox(generation, chatId, sequence);
  `);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(tasks)").all();
  if (!columns.some((c) => c.name === "cwd")) db.exec("ALTER TABLE tasks ADD COLUMN cwd TEXT");
  if (!columns.some((c) => c.name === "continuationId")) {
    db.transaction(() => db.exec(`
      CREATE TABLE tasks_next (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, generation TEXT NOT NULL,
        chatId TEXT NOT NULL, kind TEXT NOT NULL, senderId TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
        threadId TEXT, turnId TEXT, result TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL, cwd TEXT, continuationId INTEGER);
      INSERT INTO tasks_next (id,platform,generation,chatId,kind,senderId,prompt,status,threadId,turnId,result,createdAt,cwd)
        SELECT id,platform,generation,chatId,kind,senderId,prompt,status,threadId,turnId,result,createdAt,cwd FROM tasks;
      DROP TABLE tasks;
      ALTER TABLE tasks_next RENAME TO tasks;
    `)).immediate();
  }
  if (!columns.some(c => c.name === "attachment")) db.exec("ALTER TABLE tasks ADD COLUMN attachment TEXT");
  if (!db.query<{ name: string }, []>("PRAGMA table_info(outbox)").all().some(c => c.name === "link"))
    db.exec("ALTER TABLE outbox ADD COLUMN link TEXT");
  // Roots use their own id. Reconstruct old conversations from actual Codex threads,
  // never from prompt text. A queued/cancelled follow-up may not have a thread yet.
  if (!columns.some(c => c.name === "conversationId")) {
    db.transaction(() => db.exec(`
      ALTER TABLE tasks ADD COLUMN conversationId INTEGER;
      WITH roots AS (
        SELECT id, min(id) OVER (
          PARTITION BY platform,generation,chatId,kind,senderId,cwd,threadId
        ) AS root FROM tasks WHERE threadId IS NOT NULL
      )
      UPDATE tasks SET conversationId = roots.root FROM roots
        WHERE tasks.id = roots.id AND roots.root <> tasks.id;
      WITH RECURSIVE pending(id,root) AS (
        SELECT id,coalesce(conversationId,id) FROM tasks WHERE threadId IS NOT NULL OR continuationId IS NULL
        UNION ALL
        SELECT child.id,pending.root FROM pending
          JOIN tasks parent ON parent.id=pending.id
          JOIN tasks child ON child.continuationId=parent.id AND child.id>parent.id
        WHERE child.threadId IS NULL AND child.platform=parent.platform AND child.generation=parent.generation
          AND child.chatId=parent.chatId AND child.kind=parent.kind AND child.senderId=parent.senderId AND child.cwd=parent.cwd
      )
      UPDATE tasks SET conversationId = pending.root FROM pending
        WHERE tasks.id=pending.id AND tasks.threadId IS NULL AND pending.root<>tasks.id;
    `)).immediate();
  }
  db.exec(`CREATE INDEX IF NOT EXISTS tasks_conversation ON tasks(coalesce(conversationId,id),id);
   CREATE INDEX IF NOT EXISTS tasks_cwd_status ON tasks(cwd,status,id);
   CREATE INDEX IF NOT EXISTS tasks_status_id ON tasks(status,id);
   CREATE INDEX IF NOT EXISTS tasks_thread ON tasks(threadId,status);
   CREATE UNIQUE INDEX IF NOT EXISTS tasks_thread_turn ON tasks(threadId,turnId) WHERE turnId IS NOT NULL;
   CREATE INDEX IF NOT EXISTS tasks_page ON tasks(createdAt DESC,('im-'||id) DESC,cwd);
   CREATE INDEX IF NOT EXISTS tasks_stats ON tasks(cwd,status,createdAt);`);
}
