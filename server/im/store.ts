import { isExecuting, transitionStatus, type TaskStatus } from "../../shared/task-lifecycle";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../operations/database";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Bot, Destination, ImLink, Incoming, Platform } from "./types";
import { initializeImSchema } from "./store-schema";

export type Status = TaskStatus;
export type Task = Destination & {
  id: number;
  cwd: string | null;
  platform: Platform;
  generation: string;
  prompt: string;
  status: Status;
  threadId: string | null;
  turnId: string | null;
  continuationId: number | null;
  conversationId: number | null;
  attachment: string | null;
  result: string;
  createdAt: number;
};
type Group = { chatId: string; label: string; confirmed: number };
export type Delivery = Destination & {
  id: string;
  platform: Platform;
  generation: string;
  text: string;
  failures: number;
  link: string | null;
};
const digest = (code: string) => createHash("sha256").update(code).digest("hex");

export class ImStore {
  private db: Database;

  constructor(
    directory: string,
    private readonly project: string = directory,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = openDatabase(join(directory, "im.sqlite"));
    initializeImSchema(this.db);
  }

  transaction<T>(run: () => T) {
    return this.db.transaction(run).immediate();
  }

  bot(platform: Platform) {
    return this.db.query<Bot, [Platform]>("SELECT * FROM bots WHERE platform = ?").get(platform);
  }

  configure(platform: Platform, appId: string, secret: string) {
    this.transaction(() => {
      const current = this.bot(platform);
      if (current?.appId === appId) {
        this.db.run("UPDATE bots SET secret = ? WHERE platform = ?", [secret, platform]);
        return;
      }
      this.remove(platform);
      this.db.run("INSERT INTO bots VALUES (?, ?, ?, ?, NULL)", [platform, randomUUID(), appId, secret]);
    });
  }

  remove(platform: Platform) {
    const generation = this.bot(platform)?.generation;
    if (!generation) return;
    this.transaction(() => {
      this.db.run("UPDATE tasks SET status = 'cancelled' WHERE generation = ? AND status = 'queued'", [
        generation,
      ]);
      this.db.run("DELETE FROM outbox WHERE generation = ?", [generation]);
      this.db.run("DELETE FROM pairing WHERE generation = ?", [generation]);
      this.db.run("DELETE FROM chat_groups WHERE generation = ?", [generation]);
      this.db.run("DELETE FROM chat_projects WHERE generation = ?", [generation]);
      this.db.run("DELETE FROM subscriptions WHERE generation = ?", [generation]);
      this.db.run("DELETE FROM receipts WHERE generation = ?", [generation]);
      this.db.run("DELETE FROM bots WHERE platform = ?", [platform]);
    });
  }

  pairingCode(bot: Bot, now: number) {
    const code = randomBytes(12).toString("base64url");
    this.db.run("INSERT OR REPLACE INTO pairing VALUES (?, ?, ?)", [bot.generation, digest(code), now + 600_000]);
    return code;
  }

  bindOwner(bot: Bot, sender: string, code: string, now: number) {
    const valid = this.db.run("DELETE FROM pairing WHERE generation = ? AND digest = ? AND expires > ?", [
      bot.generation,
      digest(code),
      now,
    ]).changes;
    return (
      valid > 0 &&
      this.db.run("UPDATE bots SET ownerId = ? WHERE generation = ? AND ownerId IS NULL", [sender, bot.generation])
        .changes > 0
    );
  }

  recordMessage(bot: Bot, id: string, now: number) {
    this.db.run("DELETE FROM receipts WHERE receivedAt < ?", [now - 30 * 86_400_000]);
    return this.db.run("INSERT OR IGNORE INTO receipts VALUES (?, ?, ?)", [bot.generation, id, now]).changes > 0;
  }

  suggestGroup(bot: Bot, message: Incoming) {
    this.db.run("INSERT OR IGNORE INTO chat_groups (generation, chatId, label) VALUES (?, ?, ?)", [
      bot.generation,
      message.chatId,
      message.label.slice(0, 160),
    ]);
  }

  groups(bot: Bot) {
    return this.db
      .query<Group, [string]>(
        "SELECT chatId, label, confirmed FROM chat_groups WHERE generation = ? ORDER BY rowid DESC",
      )
      .all(bot.generation);
  }

  confirmGroup(bot: Bot, chatId: string, label?: string) {
    return (
      this.db.run("UPDATE chat_groups SET confirmed = 1, label = coalesce(?, label) WHERE generation = ? AND chatId = ?", [
        label || null,
        bot.generation,
        chatId,
      ]).changes > 0
    );
  }

  allowGroup(bot: Bot, chatId: string) {
    return Boolean(
      this.db
        .query("SELECT 1 FROM chat_groups WHERE generation = ? AND chatId = ? AND confirmed = 1")
        .get(bot.generation, chatId),
    );
  }

  removeGroup(bot: Bot, chatId: string) {
    this.transaction(() => {
      this.db.run("DELETE FROM chat_groups WHERE generation = ? AND chatId = ?", [bot.generation, chatId]);
      this.db.run("DELETE FROM chat_projects WHERE generation = ? AND chatId = ? AND kind = 'group'", [bot.generation, chatId]);
      this.db.run("DELETE FROM subscriptions WHERE generation = ? AND chatId = ? AND kind = 'group'", [bot.generation, chatId]);
      this.db.run("DELETE FROM outbox WHERE generation = ? AND chatId = ?", [bot.generation, chatId]);
      this.db.run(
        "UPDATE tasks SET status = 'cancelled' WHERE generation = ? AND chatId = ? AND status = 'queued'",
        [bot.generation, chatId],
      );
    });
  }

  chatProject(bot: Bot, chat: Pick<Destination, 'chatId' | 'kind'>, fallback = this.project) {
    return this.db.query<{ cwd: string }, [string, string, string]>(
      "SELECT cwd FROM chat_projects WHERE generation=? AND chatId=? AND kind=?",
    ).get(bot.generation, chat.chatId, chat.kind)?.cwd ?? fallback;
  }

  setChatProject(bot: Bot, chat: Pick<Destination, 'chatId' | 'kind'>, cwd: string) {
    this.db.run("INSERT OR REPLACE INTO chat_projects(generation,chatId,kind,cwd) VALUES(?,?,?,?)", [
      bot.generation, chat.chatId, chat.kind, cwd,
    ]);
  }

  taskDirectories() {
    return this.db.query<{ cwd: string }, []>("SELECT DISTINCT cwd FROM tasks WHERE cwd IS NOT NULL").all().map(row => row.cwd);
  }

  subscribe(bot: Bot, chat: Destination, enabled: boolean) {
    if (enabled) this.db.run("INSERT OR REPLACE INTO subscriptions VALUES(?,?,?,?)", [bot.generation, chat.chatId, chat.kind, chat.senderId]);
    else this.db.run("DELETE FROM subscriptions WHERE generation=? AND chatId=? AND kind=?", [bot.generation, chat.chatId, chat.kind]);
  }

  subscribers(bot: Bot) {
    return this.db.query<Destination, [string]>("SELECT chatId,kind,senderId FROM subscriptions WHERE generation=?").all(bot.generation);
  }

  recordNotice(id: string, now: number) {
    this.db.run("DELETE FROM notice_receipts WHERE createdAt < ?", [now - 30 * 86_400_000]);
    return this.db.run("INSERT OR IGNORE INTO notice_receipts VALUES(?,?)", [id, now]).changes > 0;
  }

  deliveryMetrics(bot: Bot) {
    return this.db.query<{ pending: number; retrying: number }, [string]>(
      "SELECT count(*) AS pending, count(CASE WHEN failures > 0 THEN 1 END) AS retrying FROM outbox WHERE generation=?",
    ).get(bot.generation)!;
  }

  addTask(bot: Bot, incoming: Incoming, now: number, prior: Task | null = null, cwd = this.project) {
    return Number(
      this.db.run(
        `
      INSERT INTO tasks (platform, generation, chatId, kind, senderId, prompt, status, createdAt, cwd, continuationId, conversationId, attachment)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
    `,
        [
          bot.platform,
          bot.generation,
          incoming.chatId,
          incoming.kind,
          incoming.senderId,
          incoming.text,
          now,
          cwd,
          prior?.id ?? null,
          prior?.conversationId ?? prior?.id ?? null,
          incoming.attachment ? JSON.stringify(incoming.attachment) : null,
        ],
      ).lastInsertRowid,
    );
  }

  task(id: number, projects = [this.project]) {
    return this.db
      .query<Task, [number, string]>("SELECT * FROM tasks WHERE id = ? AND cwd IN (SELECT value FROM json_each(?))")
      .get(id, JSON.stringify(projects));
  }

  conversationTurn(id: number) {
    const task = this.db.query<{ conversationId: number | null }, [number]>(
      "SELECT conversationId FROM tasks WHERE id=?",
    ).get(id);
    if (!task) return 1;
    const root = task.conversationId ?? id;
    return this.db.query<{ n: number }, [number, number]>(
      "SELECT count(*) AS n FROM tasks WHERE coalesce(conversationId,id)=? AND id<=?",
    ).get(root, id)?.n ?? 1;
  }

  conversationTask(root: number, turn?: number, projects = [this.project]) {
    const rows = this.db.query<Task, [number, string]>(
      "SELECT * FROM tasks WHERE coalesce(conversationId,id)=? AND cwd IN (SELECT value FROM json_each(?)) ORDER BY id",
    ).all(root, JSON.stringify(projects));
    return turn === undefined ? rows.at(-1) : rows[turn - 1];
  }

  byThread(threadId: string, projects = [this.project]) {
    return this.db
      .query<Task, [string, string]>("SELECT * FROM tasks WHERE threadId = ? AND cwd IN (SELECT value FROM json_each(?)) AND status IN ('running','approval','cancelling')")
      .get(threadId, JSON.stringify(projects));
  }

  hasTurn(threadId: string, turnId: string) {
    return Boolean(this.db.query("SELECT 1 FROM tasks WHERE threadId=? AND turnId=?").get(threadId, turnId));
  }

  queueMetrics(now: number, projects = [this.project]) {
    const queued = this.db
      .query<{ count: number; oldest: number | null }, [string]>(
        "SELECT count(*) AS count,min(createdAt) AS oldest FROM tasks WHERE status='queued' AND cwd IN (SELECT value FROM json_each(?))",
      )
      .get(JSON.stringify(projects));
    return {
      queuedTasks: queued?.count ?? 0,
      oldestQueuedMs: queued?.oldest == null ? 0 : Math.max(0, now - queued.oldest),
    };
  }

  recentTasks(projects = [this.project]) {
    return this.db
      .query<Task, [string]>("SELECT * FROM tasks WHERE cwd IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT 5")
      .all(JSON.stringify(projects));
  }

  recentConversations(projects: string[]) {
    // Select distinct conversations before limiting, even when one has many recent turns.
    const roots = this.db.query<Task & { turnCount: number }, [string]>(`
      WITH recent AS (
        SELECT DISTINCT coalesce(conversationId,id) AS root FROM tasks
        WHERE cwd IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT 5
      )
      SELECT t.*, (SELECT count(*) FROM tasks WHERE coalesce(conversationId,id)=t.id) AS turnCount
      FROM recent JOIN tasks t ON t.id=recent.root
    `).all(JSON.stringify(projects));
    const history = this.db.query<Pick<Task, "id" | "prompt" | "status" | "result" | "createdAt">, [number]>(`
      SELECT id,prompt,status,result,createdAt FROM tasks
      WHERE coalesce(conversationId,id)=? ORDER BY id DESC LIMIT 10
    `);
    return roots.map(root => ({ root, turns: history.all(root.id) }))
      .sort((a, b) => b.turns[0].id - a.turns[0].id);
  }

  activeTasks(projects = [this.project]) {
    return this.db
      .query<Task, [string]>("SELECT * FROM tasks WHERE cwd IN (SELECT value FROM json_each(?)) AND status IN ('running','approval','cancelling')")
      .all(JSON.stringify(projects));
  }

  unassignedCount() {
    return this.db
      .query<{ n: number }, []>(
        "SELECT count(*) n FROM tasks WHERE cwd IS NULL AND status IN ('queued','running','approval','cancelling')",
      )
      .get()!.n;
  }

  claimTask(projects = [this.project], activeProjects = projects) {
    return this.db
      .query<Task, [string, string]>(
        `
      UPDATE tasks SET status = 'running' WHERE id = (SELECT id FROM tasks WHERE status = 'queued' AND cwd IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1)
      AND NOT EXISTS (SELECT id FROM tasks WHERE cwd IN (SELECT value FROM json_each(?)) AND status IN ('running','approval','cancelling')) RETURNING *
    `,
      )
      .get(JSON.stringify(projects), JSON.stringify(activeProjects));
  }

  setThread(id: number, threadId: string) {
    this.db.run(`UPDATE tasks SET threadId = ?,
      conversationId = CASE WHEN (SELECT threadId FROM tasks root WHERE root.id=tasks.conversationId) = ?
        THEN conversationId END WHERE id = ?`, [threadId, threadId, id]);
  }

  setTurn(id: number, turnId: string) {
    this.db.run("UPDATE tasks SET turnId = ? WHERE id = ? AND turnId IS NULL", [turnId, id]);
  }

  setStatus(id: number, from: Status, status: Status, result = "") {
    if (from !== "queued" && !isExecuting(from)) return false;
    if (!transitionStatus(from, status)) return false;
    return (
      this.db.run("UPDATE tasks SET status = ?, result = ? WHERE id = ? AND status = ?", [
        status,
        result,
        id,
        from,
      ]).changes > 0
    );
  }

  enqueue(bot: Pick<Bot, "platform" | "generation">, destination: Destination, text: string, now: number, link?: ImLink) {
    this.db.run(
      `
      INSERT INTO outbox (id, platform, generation, chatId, kind, senderId, text, nextAttempt, link)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      [
        randomUUID(),
        bot.platform,
        bot.generation,
        destination.chatId,
        destination.kind,
        destination.senderId,
        text,
        now,
        link ? JSON.stringify(link) : null,
      ],
    );
  }

  nextDelivery(generation: string, now: number) {
    return this.db
      .query<Delivery, [string, number]>(
        `
      SELECT * FROM outbox AS candidate WHERE generation = ? AND nextAttempt <= ?
      AND NOT EXISTS (SELECT 1 FROM outbox AS older WHERE older.generation = candidate.generation
        AND older.chatId = candidate.chatId AND older.sequence < candidate.sequence)
      ORDER BY sequence LIMIT 1
    `,
      )
      .get(generation, now);
  }

  delivered(id: string) {
    this.db.run("DELETE FROM outbox WHERE id = ?", [id]);
  }

  retry(delivery: Delivery, now: number) {
    this.db.run("UPDATE outbox SET failures = failures + 1, nextAttempt = ? WHERE id = ?", [
      now + Math.min(300_000, 3_000 * 2 ** delivery.failures),
      delivery.id,
    ]);
  }

  close() {
    this.db.close();
  }
}
