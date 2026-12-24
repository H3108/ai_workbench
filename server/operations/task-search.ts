import type { Database } from "bun:sqlite";
import type { TaskMatch } from "../../shared/operations";

// Each writer updates its own index in the transaction that changes the record.
// External content avoids storing another copy of prompts or replies.
export function installTaskSearch(db: Database) {
  if (!db.query("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get()) return false;
  for (const [schema, table] of [["main", "runs"], ["im", "tasks"]]) {
    if (db.query(`SELECT 1 FROM ${schema}.sqlite_master WHERE name='task_text'`).get()) continue;
    db.transaction(() => db.exec(`
      CREATE VIRTUAL TABLE ${schema}.task_text USING fts5(prompt,result,content='${table}',tokenize='trigram');
      INSERT INTO ${schema}.task_text(task_text) VALUES('rebuild');
      CREATE TRIGGER ${schema}.task_text_add AFTER INSERT ON ${table} BEGIN
        INSERT INTO task_text(rowid,prompt,result) VALUES(new.rowid,new.prompt,new.result);
      END;
      CREATE TRIGGER ${schema}.task_text_remove AFTER DELETE ON ${table} BEGIN
        INSERT INTO task_text(task_text,rowid,prompt,result) VALUES('delete',old.rowid,old.prompt,old.result);
      END;
      CREATE TRIGGER ${schema}.task_text_edit AFTER UPDATE OF prompt,result ON ${table}
      WHEN new.prompt IS NOT old.prompt OR new.result IS NOT old.result BEGIN
        INSERT INTO task_text(task_text,rowid,prompt,result) VALUES('delete',old.rowid,old.prompt,old.result);
        INSERT INTO task_text(rowid,prompt,result) VALUES(new.rowid,new.prompt,new.result);
      END;
    `)).immediate();
  }
  return true;
}

export type MatchField = TaskMatch["field"];
export function searchKeys(db: Database, indexed: boolean, term: string, scope: string[]) {
  const hits = new Map<string, MatchField>();
  const number = /^(?:(任务|对话|会话)\s*)?[#＃]\s*(\d+)(?:\.(\d+))?$/.exec(term);
  if (number && number[1] === "任务" && !number[3]) {
    hits.set("im-" + Number(number[2]), "task");
    return hits;
  }
  const paths = JSON.stringify(scope);
  if (number) {
    const sql = `SELECT id FROM im.tasks
      WHERE coalesce(conversationId,id)=? AND cwd IN (SELECT value FROM json_each(?)) ORDER BY id`;
    const conversation = Number(number[2]);
    if (!Number.isSafeInteger(conversation)) return hits;
    if (number[3]) {
      const turn = Number(number[3]);
      if (!Number.isSafeInteger(turn) || turn < 1) return hits;
      const row = db.query<{ id: number }, [number, string, number]>(sql + " LIMIT 1 OFFSET ?")
        .get(conversation, paths, turn - 1);
      if (row) hits.set("im-" + row.id, "task");
    } else {
      const ids = db.query<{ id: number }, [number, string]>(sql);
      for (const row of ids.iterate(conversation, paths)) hits.set("im-" + row.id, "conversation");
    }
    return hits;
  }

  // One- and two-character Chinese searches still use exact substring matching.
  const useIndex = indexed && [...term].length >= 3 && !term.includes("\0");
  for (const im of [false, true]) {
    const table = im ? "im.tasks" : "runs";
    const index = im ? "im.task_text" : "main.task_text";
    const args: (string | number)[] = [term, term, term, term, paths];
    let candidates = "";
    if (useIndex) {
      candidates = `AND (rowid IN (SELECT rowid FROM ${index} WHERE task_text MATCH ?) OR id=? OR threadId=?)`;
      args.push('"' + term.replaceAll('"', '""') + '"', im ? term.slice(3) : term, term);
    }
    const rows = db.query<{ key: string; hit: MatchField | null }, (string | number)[]>(`
      SELECT ${im ? "'im-'||id" : "id"} AS key,
        CASE WHEN ${im ? "'im-'||id" : "id"}=? THEN 'task' WHEN threadId=? THEN 'conversation'
        WHEN instr(lower(prompt),lower(?))>0 THEN 'prompt'
        WHEN instr(lower(result),lower(?))>0 THEN 'result' END AS hit
      FROM ${table} WHERE cwd IN (SELECT value FROM json_each(?)) ${candidates} AND hit IS NOT NULL`);
    for (const row of rows.iterate(...args)) if (row.hit) hits.set(row.key, row.hit);
  }
  return hits;
}
