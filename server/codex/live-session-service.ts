import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { applyRolloutEvent, newState, type LiveState, type Plan } from "./rollout-parser";
export { applyRolloutEvent, parseRollout } from "./rollout-parser";

// A task_started record resets every field used to reconstruct the current turn.
// Locate it near the end before replaying a cold rollout. Older formats fall back
// to the full sequential reader.
async function latestTurnOffset(file: FileHandle, size: number) {
  const length = Math.min(size, 4 * 1024 * 1024);
  if (size <= 64 * 1024) return 0;
  const start = size - length;
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.read(buffer, 0, length, start);
  const tail = buffer.subarray(0, bytesRead);
  let end = tail.lastIndexOf(10);
  while (end > 0) {
    const previous = tail.lastIndexOf(10, end - 1);
    if (previous < 0 && start) break;
    const line = tail.subarray(previous + 1, end);
    if (line.includes('task_started')) {
      try {
        const event = JSON.parse(line.toString('utf8'));
        if (event.type === 'event_msg' && event.payload?.type === 'task_started' && event.payload.turn_id)
          return start + previous + 1;
      } catch {}
    }
    end = previous;
  }
  return 0;
}

export class LiveSessionStore {
  #entries = new Map<
    string,
    { offset: number; remainder: string; state: LiveState; decoder: TextDecoder; inode: number; bytes: number }
  >();
  #limit;
  #byteLimit;
  #cachedBytes = 0;
  #reading = new Map<string, Promise<{ active: boolean; lastEventAt: string | null; turn: LiveState['turn']; plan: Plan | null }>>();
  #generation = 0;

  constructor(limit = 64, byteLimit = 32 * 1024 * 1024) {
    this.#limit = limit;
    this.#byteLimit = byteLimit;
  }

  read(path: string) {
    const existing = this.#reading.get(path);
    if (existing) return existing;
    const current = this.#read(path, this.#generation).finally(() => {
      if (this.#reading.get(path) === current) this.#reading.delete(path);
    });
    this.#reading.set(path, current);
    return current;
  }

  async #read(path: string, generation: number) {
    let entry = this.#entries.get(path);
    const file = await open(path, "r");
    try {
      const { size, ino } = await file.stat();
      const prior = entry;
      if (!entry || size < entry.offset || entry.inode !== ino)
        entry = { offset: await latestTurnOffset(file, size), remainder: "", state: newState(), decoder: new TextDecoder(), inode: ino, bytes: 0 };
      const changed = entry !== prior || size !== entry.offset;
      const bytes = Buffer.allocUnsafe(Math.min(size - entry.offset, 64 * 1024));
      while (entry.offset < size) {
        const { bytesRead: count } = await file.read(bytes, 0, Math.min(bytes.length, size - entry.offset), entry.offset);
        if (!count) break;
        entry.offset += count;
        const lines = (entry.remainder + entry.decoder.decode(bytes.subarray(0, count), { stream: true })).split(
          "\n",
        );
        entry.remainder = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            applyRolloutEvent(entry.state, JSON.parse(line));
          } catch {
            /* Ignore malformed historical records. */
          }
        }
      }
      if (generation !== this.#generation) throw new Error('Codex app-server exited');
      if (changed) {
        const state = entry.state;
        entry.bytes = 2 * (entry.remainder.length + JSON.stringify([state.turn, state.plan, state.lastLegacyUserMessage,
          [...state.itemIndex], [...state.commandCalls], [...state.pendingPlans]]).length);
      }
      this.#entries.delete(path);
      // Recalculate from the bounded map since an in-flight read may have been evicted.
      this.#cachedBytes = [...this.#entries.values()].reduce((sum, value) => sum + value.bytes, 0);
      if (entry.bytes <= this.#byteLimit) {
        this.#entries.set(path, entry);
        this.#cachedBytes += entry.bytes;
      }
      while (this.#entries.size > this.#limit || this.#cachedBytes > this.#byteLimit) {
        const key = this.#entries.keys().next().value!;
        this.#cachedBytes -= this.#entries.get(key)!.bytes;
        this.#entries.delete(key);
      }
      return {
        active: entry.state.active,
        lastEventAt: entry.state.lastEventAt,
        turn: entry.state.active && entry.state.turn ? structuredClone(entry.state.turn) : null,
        plan: entry.state.plan ? structuredClone(entry.state.plan) : null,
      };
    } finally {
      await file.close();
    }
  }

  clear() {
    this.#generation++;
    this.#entries.clear();
    this.#reading.clear();
    this.#cachedBytes = 0;
  }
  trim() {
    for (const [path, entry] of this.#entries) {
      if (this.#reading.has(path)) continue;
      this.#entries.delete(path);
      this.#cachedBytes -= entry.bytes;
    }
  }
  metrics() { return { liveSessionCacheBytes: this.#cachedBytes, liveSessionCacheEntries: this.#entries.size }; }
}
