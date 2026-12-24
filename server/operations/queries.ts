import { archiveAge, createConversationIndex, pending } from "./conversation-index";
import type { Database } from "bun:sqlite";
import type { Execution, TaskCounts, TaskMatch, TaskPage } from "../../shared/operations";

const pageSize = 20;
const turnPageSize = 10;
const day = 86400000;
const sources = ["runs", "im.tasks"] as const;

function preview(task: Execution, field: TaskMatch["field"], term: string) {
  if (field === "task" || field === "conversation") return task.prompt.slice(0, 96);
  const text = task[field];
  const at = text.toLowerCase().indexOf(term.toLowerCase());
  const start = Math.max(0, at - 12);
  const end = start + 96 + term.length;
  return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

// Fetch ordered keys before loading prompt and result text. Merging two small pages
// keeps SQLite from sorting all historical messages for each visible refresh.
export function historyQueries(
  db: Database,
  defaultCwd: string,
  allowed: (cwd: string) => boolean,
  now: () => number,
  enrich: (row: Execution) => Execution,
) {
  function dataVersion() {
    return JSON.stringify([
      db.query("SELECT total_changes() changes").get(),
      db.query("PRAGMA im.data_version").get(),
      db.query("PRAGMA main.data_version").get(),
    ]);
  }
  let projectCache: { version: string; paths: string[] } | undefined;
  function projects() {
    const version = dataVersion();
    // A workspace can disappear or resolve outside the boundary without a SQLite write.
    if (projectCache?.version === version) return projectCache.paths.filter(allowed);
    const paths = new Set([defaultCwd]);
    for (const table of sources) {
      const rows = db
        .query<{ cwd: string }, []>(
          `SELECT DISTINCT cwd FROM ${table} WHERE cwd IS NOT NULL ORDER BY cwd`,
        )
        .all();
      for (const row of rows) paths.add(row.cwd);
    }
    projectCache = { version, paths: [...paths] };
    return projectCache.paths.filter(allowed);
  }
  const selectRun = `SELECT runs.*,coalesce(recovery.failures,0) failures,recovery.checkedAt
    FROM runs LEFT JOIN recovery USING(id)`;
  const selectIm = `SELECT 'im-'||id AS id,platform AS source,cwd,prompt,'' AS model,NULL AS scheduleId,
    threadId,turnId,status,result,createdAt,NULL AS finishedAt FROM im.tasks WHERE cwd IS NOT NULL`;

  function detail(id: string) {
    const row = id.startsWith("im-")
      ? db.query<Execution, [string]>(`${selectIm} AND id=?`).get(id.slice(3))
      : db.query<Execution, [string]>(`${selectRun} WHERE id=?`).get(id);
    return row && row.id === id && allowed(row.cwd) ? enrich(row) : null;
  }
  // Keep the merged key order, but fetch the visible rows in at most two indexed queries.
  function loadPage(ids: string[]) {
    const runs = ids.filter(id => !id.startsWith("im-"));
    const messages = ids.filter(id => id.startsWith("im-")).map(id => id.slice(3));
    const rows = new Map<string, Execution>();
    const byId = "id IN (SELECT value FROM json_each(?))";
    function collect(sql: string, batch: string[]) {
      if (!batch.length) return;
      for (const row of db.query<Execution, [string]>(sql).all(JSON.stringify(batch))) rows.set(row.id, row);
    }
    collect(`${selectRun} WHERE ${byId}`, runs);
    collect(`${selectIm} AND ${byId}`, messages);
    const tasks: Execution[] = [];
    const checked = new Map<string, boolean>();
    for (const id of ids) {
      const row = rows.get(id);
      if (!row) continue;
      if (!checked.has(row.cwd)) checked.set(row.cwd, allowed(row.cwd));
      if (checked.get(row.cwd)) tasks.push(enrich(row));
    }
    return tasks;
  }

  const selectConversations = createConversationIndex(db, dataVersion);

  function conversations(query: URLSearchParams, selects: string[], args: (string | number)[], offset: number, scope: string[], at: number): TaskPage {
    const { visible, term, hits, counts, total, more } = selectConversations(query, selects, args, offset, scope, at);
    const summary = query.get("summary") === "1";
    const expanded = new Set(query.getAll("expand"));
    const ids = new Set<string>();
    const page = visible.map(group => {
      const first = group.ids.at(-1)!;
      ids.add(first);
      ids.add(group.latest);
      const matches = hits ? group.ids.filter(id => hits.has(id)) : [];
      if (matches.length) ids.add(matches[0]);
      const matchPage = matches.length ? Math.floor(group.ids.indexOf(matches[0]) / turnPageSize) : 0;
      const requested = Number(query.get("turnOffset." + group.latest) ?? matchPage * turnPageSize);
      const turnOffset = Number.isSafeInteger(requested) && requested >= 0 && requested < group.ids.length ? requested : 0;
      const turns = !summary || expanded.has(first) ? group.ids.slice(turnOffset, turnOffset + turnPageSize) : [];
      for (const id of turns) ids.add(id);
      return { group, first, turnOffset, turns, matches };
    });
    const records = new Map(loadPage([...ids]).map(task => [task.id, task]));
    const tasks: TaskPage["tasks"] = [];
    for (const { group, first, turnOffset, turns, matches } of page) {
      const latest = records.get(group.latest);
      const root = records.get(first);
      if (!root || !latest) continue;
      const hit = records.get(matches[0]);
      const field = hits?.get(matches[0]);
      const match = hit && field ? { field, id: hit.id, count: matches.length, excerpt: preview(hit, field, term) } : undefined;
      tasks.push({ ...latest, threadId: group.thread, result: summary ? "" : latest.result, conversation: {
        match, id: first, imId: group.imId, title: root.prompt, count: group.ids.length, offset: turnOffset,
        pageSize: turnPageSize,
        turns: turns.flatMap(id => {
          const turn = records.get(id);
          return turn ? [{ ...turn, conversationTurn: group.ids.length - group.ids.indexOf(id) }] : [];
        }),
      } });
    }
    return { tasks, more, projects: scope, total, facets: counts };
  }

  function list(query: URLSearchParams): TaskPage {
    const scope = projects();
    const scopeJson = JSON.stringify(scope);
    const offset = Math.min(1000000, Math.max(0, Math.floor(Number(query.get("offset")) || 0)));
    const args: (string | number)[] = [];
    const selects: string[] = [];
    const grouped = query.get("view") === "conversations";
    const search = query.get("q")?.trim().slice(0, 150);
    const source = query.get("source");
    const archive = query.get("range"),
      at = now(), cutoff = at - archiveAge;
    for (const table of sources) {
      const im = table === "im.tasks";
      if (im && query.get("scheduleId")) continue;
      if (!im && source === "im") continue;
      const conditions = ["cwd IN (SELECT value FROM json_each(?))"];
      args.push(scopeJson);
      for (const key of ["cwd", "status", "source", "scheduleId"]) {
        const value = query.get(key);
        if (key === "source" && source === "im") continue;
        if (value) {
          conditions.push((im && key === "source" ? "platform" : key) + "=?");
          args.push(value);
        }
      }
      if (archive === "older" || archive === "recent") {
        conditions.push(
          archive === "older"
            ? `createdAt<? AND status NOT IN ${pending}`
            : `(createdAt>=? OR status IN ${pending})`,
        );
        args.push(cutoff);
      }
      if (archive === "day") {
        conditions.push("createdAt>=?");
        args.push(at - day);
      }
      if (search && !grouped) {
        conditions.push("instr(lower(prompt),lower(?))>0");
        args.push(search);
      }
      const orderIndex =
        query.get("scheduleId") || query.get("status") || query.get("cwd")
          ? ""
          : im
            ? "INDEXED BY tasks_page"
            : "INDEXED BY runs_page";
      if (grouped) {
        // Pending IM turns inherit the thread of their validated root. Unrelated unbound tasks stay separate.
        const fields = im
          ? `'im-'||id AS key,coalesce(conversationId,id) AS imId,
             coalesce(threadId,(SELECT root.threadId FROM im.tasks root
               WHERE root.id=tasks.conversationId AND root.cwd=tasks.cwd)) AS thread`
          : "id AS key,NULL AS imId,threadId AS thread";
        selects.push(`SELECT ${fields},cwd,createdAt,status FROM ${table} ${orderIndex} WHERE ${conditions.join(" AND ")}`);
        continue;
      }
      selects.push(`SELECT * FROM (SELECT ${im ? "'im-'||id" : "id"} AS key,createdAt FROM ${table} ${orderIndex}
    WHERE ${conditions.join(" AND ")} ORDER BY createdAt DESC,key DESC LIMIT ?)`);
      args.push(offset + pageSize + 1);
    }
    if (!selects.length) return { tasks: [], more: false, projects: scope };
    if (grouped) return conversations(query, selects, args, offset, scope, at);
    const keys = db
      .query<{ key: string }, (string | number)[]>(
        selects.join(" UNION ALL ") + ` ORDER BY createdAt DESC,key DESC LIMIT ${pageSize + 1} OFFSET ?`,
      )
      .all(...args, offset);
    return {
      tasks: loadPage(keys.slice(0, pageSize).map(row => row.key)),
      more: keys.length > pageSize,
      projects: scope,
    };
  }
  let cache: { scope: string; at: number; expires: number; version: string; counts: TaskCounts } | undefined;
  function counts(): TaskCounts {
    const scope = JSON.stringify(projects()),
      at = now();
    const version = dataVersion();
    if (cache && cache.scope === scope && version === cache.version && at >= cache.at && at < cache.expires)
      return cache.counts;
    const result: TaskCounts = { active: 0, approval: 0, queued: 0, failed: 0, completed: 0, cancelled: 0 };
    let expires = at + 5000;
    for (const table of sources) {
      // One indexed range per status avoids a large temporary GROUP BY tree.
      for (const status of [
        "queued",
        "running",
        "approval",
        "cancelling",
        "failed",
        "interrupted",
        "completed",
        "cancelled",
      ] as const) {
        const recent = status === "completed" || status === "failed" || status === "interrupted" || status === "cancelled";
        const { n, oldest } = db
          .query<{ n: number; oldest: number | null }, [string, string, number]>(
            `SELECT count(*) n, min(createdAt) oldest FROM ${table}
          WHERE cwd IN (SELECT value FROM json_each(?)) AND status=? AND createdAt>=?`,
          )
          .get(scope, status, recent ? at - day : 0)!;
        if (recent && oldest !== null) expires = Math.min(expires, oldest + day + 1);
        if (status === "completed" || status === "cancelled" || status === "queued") result[status] += n;
        else if (status === "failed" || status === "interrupted") result.failed += n;
        else {
          result.active += n;
          if (status === "approval") result.approval += n;
        }
      }
    }
    cache = { scope, at, expires, version, counts: result };
    return result;
  }
  return { projects, detail, counts, list };
}
