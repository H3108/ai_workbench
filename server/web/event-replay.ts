import { randomUUID } from "node:crypto";
import { isRecord, type BridgeEvent } from "../../shared/contracts";

const replayable = new Set(["turn/completed", "thread/started", "thread/name/updated", "thread/archived", "thread/unarchived"]);

export function createEventReplay() {
  const epoch = randomUUID();
  let sequence = 0;
  let bytes = 0;
  const records: { sequence: number; text: string; full?: string; threadId?: string; bytes: number }[] = [];
  const cursor = () => `${epoch}:${sequence}`;
  function record(event: BridgeEvent) {
    if (event.type !== "codex/notification" || !replayable.has(event.payload.method)) return undefined;
    sequence++;
    const eventCursor = cursor();
    let summary = event;
    const params = event.payload.params;
    if (event.payload.method === "turn/completed" && isRecord(params?.turn)) {
      const { items: _, ...turn } = params.turn;
      summary = { ...event, payload: { ...event.payload, params: { ...params, turn } } };
    }
    const text = JSON.stringify({ ...summary, eventCursor });
    const threadId = typeof params?.threadId === 'string' ? params.threadId : undefined;
    const full = threadId && summary !== event ? JSON.stringify({ ...event, eventCursor }) : undefined;
    const retained = full && Buffer.byteLength(full) < 512 * 1024 ? full : undefined;
    const size = Buffer.byteLength(text) + (retained ? Buffer.byteLength(retained) : 0);
    if (size > 2 * 1024 * 1024) { records.length = 0; bytes = 0; return eventCursor; }
    records.push({ sequence, text, full: retained, threadId, bytes: size });
    bytes += size;
    while (records.length > 256 || bytes > 2 * 1024 * 1024) bytes -= records.shift()!.bytes;
    return eventCursor;
  }
  function after(value: string | null, threadId: string | null = null) {
    if (!value?.startsWith(epoch + ':')) return [];
    const last = Number(value.slice(epoch.length + 1));
    if (!Number.isSafeInteger(last) || last < (records[0]?.sequence ?? sequence + 1) - 1 || last > sequence) return [];
    return records.filter(record => record.sequence > last).map(record => record.threadId === threadId && record.full ? record.full : record.text);
  }
  return { record, after, cursor };
}
