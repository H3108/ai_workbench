import { createHash } from "node:crypto";
import { isRecord, type Params } from "../../shared/contracts";

type Page = { revision: string; page: Params; byId: Map<string, string> };
type Entry = { expires: number; pending?: Promise<Page>; current?: Page; previous?: Page };

export function createThreadListCache(read: (params: Params) => Promise<unknown>, now = Date.now) {
  const entries = new Map<string, Entry>();
  async function list(params: Params) {
    const { webuiListRevision: known, ...input } = params;
    const key = JSON.stringify(input);
    let entry = entries.get(key);
    if (!entry) {
      entry = { expires: 0 };
      entries.set(key, entry);
      if (entries.size > 8) entries.delete(entries.keys().next().value!);
    }
    const cached = entry;
    if (!cached.pending && (!cached.current || now() >= cached.expires)) {
      cached.pending = read(input).then(result => {
        if (!isRecord(result) || !Array.isArray(result.data)) throw new Error("Invalid thread list");
        const revision = createHash("sha256").update(JSON.stringify(result)).digest("base64url");
        const byId = new Map<string, string>();
        for (const item of result.data) if (isRecord(item) && typeof item.id === "string") byId.set(item.id, JSON.stringify(item));
        const page = { page: result, revision, byId };
        if (cached.current?.revision !== revision) {
          cached.previous = cached.current;
          cached.current = page;
        }
        cached.expires = now() + 750;
        return page;
      }).finally(() => { cached.pending = undefined; });
    }
    const current = cached.pending ? await cached.pending : cached.current!;
    if (known === current.revision) return { revision: current.revision, unchanged: true };
    const previous = cached.previous;
    const data = current.page.data as Params[];
    if (previous && previous.revision === known && current.byId.size === data.length) {
      const { data: _, ...metadata } = current.page;
      return { ...metadata, revision: current.revision, order: data.map(item => item.id),
        changed: data.filter(item => previous.byId.get(String(item.id)) !== current.byId.get(String(item.id))) };
    }
    return { ...current.page, revision: current.revision };
  }
  return { list, invalidate: () => { for (const entry of entries.values()) entry.expires = 0; }, trim() {
    for (const [key, entry] of entries) if (!entry.pending) entries.delete(key);
  } };
}
