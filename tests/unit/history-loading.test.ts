import { expect, test } from "bun:test";
import { createHistory } from "../../public/codex/conversation/history";
import type { Rpc } from "../../public/codex/types";

test("known conversations load metadata and a page concurrently, preferring complete history", async () => {
  const read = Promise.withResolvers<unknown>();
  const calls: string[] = [];
  const history = createHistory((async (method: string) => {
    calls.push(method);
    if (method === "thread/read") return read.promise;
    throw new Error("page unavailable");
  }) as Rpc);
  const pending = history.open("one", true);
  expect(calls.sort()).toEqual(["thread/read", "thread/turns/list"]);
  read.resolve({ thread: { id: "one", cwd: "/repo", turns: [{ id: "saved" }] } });
  expect((await pending).thread.turns?.[0].id).toBe("saved");
});

test("unknown conversations validate identity before reading any turns", async () => {
  const calls: string[] = [];
  const history = createHistory((async (method: string) => {
    calls.push(method);
    return { thread: { id: "another", cwd: "/repo" } };
  }) as Rpc);
  await expect(history.open("requested")).rejects.toThrow("Invalid thread metadata");
  expect(calls).toEqual(["thread/read"]);
});

test("invalid turn pages do not permanently downgrade the connection", async () => {
  let bad = true;
  const history = createHistory((async (method: string) => {
    if (method === "thread/read") return { thread: { id: "one", cwd: "/repo" } };
    return { data: bad ? [null] : [{ id: "turn" }] };
  }) as Rpc);
  await expect(history.open("one", true)).rejects.toThrow("Invalid turn page");
  bad = false;
  expect((await history.open("one", true)).thread.turns?.[0].id).toBe("turn");
});
