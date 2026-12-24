import type { Database } from "bun:sqlite";
import type { Execution, TaskPage } from "../../shared/operations";
import { installTaskSearch, searchKeys, type MatchField } from "./task-search";

export const archiveAge = 90 * 86400000;
export const pending = "('queued','running','approval','cancelling')";

type Key = { key: string; cwd: string; thread: string | null; imId: number | null; status: Execution["status"] };
type Group = { latest: string; thread: string | null; status: Execution["status"]; imId: number | null; ids: string[] };

// The rolling window includes its exact boundary, even without a database write.
function nextRangeChange(db: Database, at: number, age: number, includePending: boolean) {
  let expires = Infinity;
  for (const table of ["runs", "im.tasks"]) {
    const row = db.query<{ createdAt: number }, [number]>(
      `SELECT createdAt FROM ${table} WHERE createdAt>=? ${includePending ? "" : `AND status NOT IN ${pending}`} ORDER BY createdAt LIMIT 1`,
    ).get(at - age);
    if (row) expires = Math.min(expires, row.createdAt + age + 1);
  }
  return expires;
}

// IM writes through a separate connection. Keep the grouping revision in each database
// so that it advances atomically with the rows, including changes made by other writers.
function groupingRevision(db: Database) {
  for (const [schema, table, extra] of [
    ["main", "runs", ["source", "scheduleId"]],
    ["im", "tasks", ["platform", "conversationId"]],
  ] as const) {
    const columns = ["id", "cwd", "threadId", "status", "createdAt", ...extra];
    const changed = columns.map(name => `OLD.${name} IS NOT NEW.${name}`).join(" OR ");
    const bump = "UPDATE conversation_revision SET revision = revision + 1;";
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${schema}.conversation_revision (
        id INTEGER PRIMARY KEY CHECK (id=1), revision INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO ${schema}.conversation_revision VALUES (1,0);
      CREATE TRIGGER IF NOT EXISTS ${schema}.conversation_insert AFTER INSERT ON ${table}
        BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS ${schema}.conversation_delete AFTER DELETE ON ${table}
        BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS ${schema}.conversation_update AFTER UPDATE OF ${columns.join(",")} ON ${table}
        WHEN ${changed} BEGIN ${bump} END;
    `);
  }
  const read = db.query(`SELECT m.revision AS web, i.revision AS im
    FROM main.conversation_revision m CROSS JOIN im.conversation_revision i`);
  return () => read.get();
}

export function createConversationIndex(db: Database, dataVersion: () => string) {
  const indexed = installTaskSearch(db);
  const revision = groupingRevision(db);
  // Cache one scope of ordered identifiers only. Paging and expansion never rescan the prompts.
  let catalog: { signature: string; at: number; expires: number; groups: Group[] } | undefined;
  let selection: { term: string; quick: string; searchVersion: string; groups: Group[]; hits?: Map<string, MatchField>;
    counts: NonNullable<TaskPage["facets"]>; positions: Map<string, number> } | undefined;
  return function select(query: URLSearchParams, selects: string[], args: (string | number)[], offset: number, scope: string[], at: number) {
    const signature = JSON.stringify([scope, revision(), ...["range","source","status","cwd","scheduleId"].map(k => query.get(k))]);
    if (!catalog || signature !== catalog.signature || at < catalog.at || at >= catalog.expires) {
      const rows = db.query<Key, (string | number)[]>(selects.join(" UNION ALL ") + " ORDER BY createdAt DESC,key DESC");
      const groups: Group[] = [];
      const paths = new Map<string, Map<string, Group>>();
      for (const row of rows.iterate(...args)) {
        let path = paths.get(row.cwd);
        if (!path) paths.set(row.cwd, path = new Map());
        const identity = row.thread ?? "\0" + (row.imId ?? row.key);
        const existing = path.get(identity);
        if (existing) {
          existing.ids.push(row.key);
          existing.imId ??= row.imId;
        } else {
          const group = { latest: row.key, thread: row.thread, status: row.status, imId: row.imId, ids: [row.key] };
          path.set(identity, group);
          groups.push(group);
        }
      }
      const range = query.get("range");
      const expires = range === "day" ? nextRangeChange(db, at, 86400000, true)
        : range === "older" || range === "recent" ? nextRangeChange(db, at, archiveAge, false) : Infinity;
      catalog = { signature, at, expires, groups };
      selection = undefined;
    }
    const term = query.get("q")?.trim().slice(0, 150) ?? "";
    const quick = query.get("quick") ?? "";
    // Text is loaded afresh for visible rows. Only search hits depend on prompt/result edits.
    const searchVersion = term ? dataVersion() : "";
    if (selection && selection.searchVersion !== searchVersion) selection = undefined;
    if (!selection || selection.term !== term || selection.quick !== quick) {
      const hits = selection?.term === term ? selection.hits : term ? searchKeys(db, indexed, term, scope) : undefined;
      const counts = { all: 0, running: 0, approval: 0, failed: 0, queued: 0, cancelled: 0 };
      const groups: Group[] = [];
      const positions = new Map<string, number>();
      for (const group of catalog.groups) {
        if (hits && !group.ids.some(id => hits.has(id))) continue;
        counts.all++;
        const status = group.status === "cancelling" ? "running" : group.status === "interrupted" ? "failed" : group.status;
        if (status !== "completed") counts[status]++;
        if (quick && status !== quick) continue;
        positions.set(group.latest, groups.length);
        groups.push(group);
      }
      selection = { term, quick, searchVersion, groups, hits, counts, positions };
    }
    const { groups, hits, counts, positions } = selection;
    const size = [50, 100].includes(Number(query.get("limit"))) ? Number(query.get("limit")) : 20;
    const after = positions.get(query.get("after") ?? "");
    const before = positions.get(query.get("before") ?? "");
    const start = after !== undefined ? after + 1 : before !== undefined ? Math.max(0, before - size) : offset;
    return { visible: groups.slice(start, start + size), term, hits, counts, total: groups.length, more: start + size < groups.length };
  };
}
