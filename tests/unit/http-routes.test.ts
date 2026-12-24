import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { accountRoutes } from "../../server/accounts/routes";
import { createAccounts } from "../../server/accounts/service";
import { profileRoutes } from "../../server/accounts/profile-routes";
import { createAccountIdentityLoader, type AccountIdentity } from "../../server/accounts/profile-service";
import { imRoutes } from "../../server/im/routes";
import { operationsRoutes } from "../../server/operations/routes";
import { reviewRoutes } from "../../server/review/routes";
import { ReviewDiffStore } from "../../server/review/review-state";
import { workbenchRoutes } from "../../server/workbench/routes";
import { workspaceRoutes } from "../../server/workspace/routes";
import { createWorkspaces } from "../../server/workspace/workspaces";
import { readJsonBody } from "../../server/web/http";

const root = mkdtempSync(join(tmpdir(), "route-test-"));
const home = join(root, "home"), stateDir = join(root, "state");
mkdirSync(home);
mkdirSync(stateDir);
const workspace = workspaceRoutes(createWorkspaces({
  defaultPath: "", home, stateDir, managedProjectsDir: join(stateDir, "projects"),
  taskRoot: join(stateDir, "standalone"), configured: home, fallbackRoots: [], privateDirectories: [],
}), home, join(stateDir, "uploads"));
const accounts = createAccounts({ directory: stateDir, origin: null, mockOrigin: null });
const auth = accountRoutes(accounts, { authorized: () => false, readBody: readJsonBody, sessionsChanged() {} });
const profile = profileRoutes(createAccountIdentityLoader<AccountIdentity>(async () => ({
  displayName: "Test Owner", email: "private@example.invalid", imageUrl: null, type: "chatgpt", planType: "plus", initials: "TO",
})));
const review = reviewRoutes(new ReviewDiffStore(), async () => home);
const workbench = workbenchRoutes({ verifyModel: async () => undefined, status: async () => ({ model: "unchecked" }) } as Parameters<typeof workbenchRoutes>[0]);
const im = imRoutes({ snapshot: () => ({ bots: [] }) } as unknown as Parameters<typeof imRoutes>[0], readJsonBody);
const operations = operationsRoutes(
  { detail: () => undefined, list: () => ({ tasks: [] }) } as unknown as Parameters<typeof operationsRoutes>[0],
  { read: async () => ({ codexReady: true }) } as unknown as Parameters<typeof operationsRoutes>[1],
  { snapshot: () => ({ schedules: [] }) } as unknown as Parameters<typeof operationsRoutes>[2],
);
let base: string;
const server = createServer(async (req, res) => {
  const url = new URL(req.url!, base);
  if (url.pathname.startsWith("/api/account")) return profile(req, res, url);
  if (url.pathname.startsWith("/api/auth/")) return auth(req, res, url);
  if (url.pathname.startsWith("/api/workbench/")) return workbench(req, res, url);
  if (url.pathname.startsWith("/api/im")) return im(req, res, url);
  if (url.pathname === "/api/review/patch") return review(req, res);
  if (!await workspace(req, res, url)) await operations(req, res, url);
});
beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener");
  base = "http://127.0.0.1:" + address.port;
});
afterAll(() => {
  server.close();
  accounts.close();
  rmSync(root, { recursive: true, force: true });
});

test("profile responses omit private fields and proxy requests cannot read the local identity", async () => {
  const response = await fetch(base + "/api/account");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const data = await response.json();
  expect(data.displayName).toBe("Test Owner");
  expect(data).not.toHaveProperty("email");
  expect((await fetch(base + "/api/account/avatar")).status).toBe(404);
  expect((await fetch(base + "/api/account", { headers: { "x-forwarded-for": "127.0.0.1" } })).status).toBe(403);
});

test("project folders support Chinese names, reject duplicates and stay within the selected root", async () => {
  const create = (name: string) => fetch(base + "/api/folders", {
    method: "POST", body: JSON.stringify({ parent: home, name }),
  });
  expect((await create("项目 A")).status).toBe(201);
  expect((await create("项目 A")).status).toBe(400);
  expect((await create("../outside")).status).toBe(400);
  const listing = await (await fetch(base + "/api/folders")).json();
  expect(listing.folders.map((f: { name: string }) => f.name)).toEqual(["项目 A"]);
  expect(listing.parent).toBeNull();
});

test("folder pages preserve ordering and expose the next offset", async () => {
  for (const name of ['分页 A', '分页 B', '分页 C']) {
    const response = await fetch(base + '/api/folders', { method: 'POST', body: JSON.stringify({ parent: home, name }) });
    expect(response.status).toBe(201);
  }
  const all = await (await fetch(base + '/api/folders')).json();
  const first = await (await fetch(base + '/api/folders?limit=2')).json();
  const second = await (await fetch(base + '/api/folders?limit=2&offset=' + first.nextOffset)).json();
  expect(first.nextOffset).toBe(2);
  expect(second.nextOffset).toBeNull();
  expect([...first.folders, ...second.folders]).toEqual(all.folders);
});

test("route methods and missing resources have stable status codes", async () => {
  for (const [path, method, status] of [
    ["/auth/accounts", "GET", 401], ["/auth/logout", "GET", 405], ["/auth/feishu/app", "PUT", 401],
    ["/im", "GET", 200], ["/im/feishu/pairing", "POST", 403], ["/im", "POST", 405],
    ["/monitoring", "GET", 200], ["/tasks", "GET", 200], ["/tasks/missing", "GET", 404],
    ["/automation", "POST", 415], ["/automation", "GET", 200],
    ["/review/patch", "GET", 405], ["/review/patch", "POST", 400],
    ["/workbench/status", "GET", 200], ["/workbench/verify", "GET", 405], ["/workbench/missing", "POST", 404],
  ] as const) {
    const response = await fetch(base + "/api" + path, { method });
    expect(response.status, method + " " + path).toBe(status);
    expect(await response.json()).toBeObject();
  }
});
