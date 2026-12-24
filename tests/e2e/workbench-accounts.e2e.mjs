import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { WebSocket } from "ws";
import { artifact, fixtureEnvironment, launchOptions, root } from "./browser-runtime.mjs";

const stateDirectory = await mkdtemp(join(tmpdir(), "workbench-cloud-browser-"));
const port = await new Promise((resolve, reject) => {
  const listener = createServer();
  listener.once("error", reject);
  listener.listen(0, "127.0.0.1", () => {
    const { port } = listener.address();
    listener.close(error => error ? reject(error) : resolve(port));
  });
});
const origin = `http://127.0.0.1:${port}`;
const password = "local-account-browser-test";
const server = spawn(process.execPath, ["run", "server/index.ts"], {
  cwd: root,
  env: {
    ...fixtureEnvironment(stateDirectory), HOST: "127.0.0.1", PORT: String(port),
    AI_WORKBENCH_PUBLIC_ORIGIN: "", AI_WORKBENCH_MOCK_CLOUD: "1", AI_WORKBENCH_PASSWORD: password, AI_WORKBENCH_ACCESS_TOKEN: "",
    PATH: stateDirectory,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
for (const output of [server.stdout, server.stderr]) output.on("data", chunk => { serverLog += chunk; });
let browser;
let socket;
const browserErrors = [];
try {
  const deadline = Date.now() + 15_000;
  const ready = await new Promise((resolve, reject) => {
    async function check() {
      if (server.exitCode !== null || Date.now() > deadline) return reject(new Error(serverLog || "Workbench did not start"));
      const response = await fetch(origin + "/api/auth/status").catch(() => null);
      if (response?.ok) return resolve(response.json());
      setTimeout(check, 100);
    }
    void check();
  });
  assert.equal(ready.authenticated, false);
  assert.equal(ready.identity, null);
  assert.deepEqual(ready.methods.map(method => method.state), ["ready", "unavailable", "unavailable"]);
  browser = await chromium.launch(launchOptions());
  const recovery = await browser.newPage({ viewport: {width: 360, height: 720} });
  recovery.setDefaultTimeout(6000);
  await recovery.route("**/api/auth/status", route => route.fulfill({ json: { methods: null } }), { times: 1 });
  await recovery.goto(origin + "/login");
  await recovery.locator("#retry").click();
  await recovery.locator("#cloud-password").fill("invalid-demo-fixture");
  await recovery.locator("#cloud-button").click();
  await recovery.locator("#login-feedback").waitFor();
  await recovery.locator("#cloud-password").fill("workbench-demo");
  assert.equal(await recovery.locator("#login-feedback").isVisible(), false);
  let starts = 0;
  await recovery.route("**/api/auth/cloud/start", route => { starts++; return route.continue(); });
  await recovery.locator("#cloud-login").evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
  await recovery.waitForURL(origin + "/");
  assert.equal(starts, 1);
  await recovery.route("**/api/auth/logout", route => route.fulfill({status:503, json:{error:"退出失败"}}), { times: 1 });
  await recovery.locator(".account-menu summary").click();
  const retryLogout = recovery.locator('[data-view="session-logout"]');
  await retryLogout.click();
  await recovery.locator('[data-view="session-feedback"]').waitFor();
  assert.ok(await retryLogout.isEnabled());
  await retryLogout.click();
  await recovery.locator("#session-notice").waitFor();
  await recovery.close();
  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage();
  page.on("pageerror", error => browserErrors.push(error.message));
  page.on("console", message => { if (message.type() === "error") browserErrors.push(message.text()); });
  page.on("requestfailed", request => browserErrors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
  page.setDefaultTimeout(7_500);
  await page.goto(origin);
  await page.waitForURL(origin + "/login");
  await page.locator("#cloud-login").waitFor();
  assert.equal(await page.locator("#cloud-username").inputValue(), "demo");
  assert.equal(await page.locator("#cloud-password").inputValue(), "workbench-demo");
  await page.setViewportSize({width:1280, height:800});
  await page.screenshot({path:artifact("login-desktop.png")});
  await page.setViewportSize({width:360, height:740});
  await page.emulateMedia({colorScheme:"dark"});
  await page.screenshot({path:artifact("login-mobile.png")});
  await page.locator("#toggle-cloud").click();
  assert.equal(await page.locator("#cloud-password").getAttribute("type"), "text");
  await page.locator("#password-option").click();
  assert.equal(await page.locator("#cloud-password").getAttribute("type"), "password");
  assert.equal(await page.locator("#instance-password").inputValue(), "");
  await page.locator("#cloud-option").click();
  for (const provider of ["feishu", "dingtalk"]) {
    await page.locator(`[data-login-provider="${provider}"]`).click();
    assert.match(await page.locator("#provider-note").textContent(), /HTTPS/);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({width:1280, height:800});
  await page.emulateMedia({colorScheme:"light"});
  assert.equal(await page.locator("#binding-help").isVisible(), false);
  let settingsReads = 0;
  page.on("request", request => {
    if (request.url() === origin + "/api/auth/accounts") settingsReads++;
  });
  await page.goto(origin + "/accounts?provider=feishu");
  await page.waitForURL(url => url.searchParams.get("next") === "/accounts?provider=feishu");
  await page.getByRole("button", { name: "使用演示账号登录" }).click();
  await page.waitForURL(origin + "/accounts?provider=feishu");
  await page.locator('#chat-robots [data-im-platform="feishu"]').waitFor();
  assert.equal(await page.locator("#web-login, #login-dialog").count(), 0);
  assert.equal(settingsReads, 0);
  const accountMenu = page.locator(".account-menu");
  await accountMenu.locator("summary").click();
  await accountMenu.getByRole("link", { name: "机器人集成" }).waitFor();
  assert.equal(await accountMenu.locator("#login-settings").isVisible(), false);
  await accountMenu.getByRole("button", { name: "退出登录" }).click();
  await page.getByRole("button", { name: "使用演示账号登录" }).waitFor();
  await page.getByRole("button", { name: "使用实例密码", exact: true }).click();
  await page.getByLabel("实例密码").fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL(origin + "/");
  await accountMenu.locator("summary").press("Enter");
  await accountMenu.locator('.account-identity').getByText('实例管理员', { exact: true }).waitFor();
  await accountMenu.getByRole("link", { name: "机器人集成" }).press("Escape");
  assert.equal(await accountMenu.getAttribute("open"), null);
  assert.equal(await page.locator(":focus").evaluate(node => node.tagName), "SUMMARY");
  await accountMenu.locator("summary").click();
  await accountMenu.getByText("实例密码登录", { exact: true }).waitFor();
  await page.screenshot({path:artifact("workbench-menu.png")});
  await accountMenu.getByRole("link", { name: "机器人集成" }).click();
  await page.waitForURL(origin + "/accounts");
  assert.equal(await accountMenu.getAttribute("open"), null);
  await page.goto(origin + "/login?next=/tasks");
  await page.waitForURL(origin + "/tasks");
  assert.equal(await page.locator("#active-session").count(), 0);
  await page.reload();
  const passwordCookie = (await context.cookies()).find(item => item.name === "codex_webui_session");
  assert.ok(passwordCookie?.httpOnly);
  const passwordRequest = { headers: { cookie: `${passwordCookie.name}=${passwordCookie.value}`, origin } };
  assert.equal((await fetch(origin + "/api/health", passwordRequest)).status, 200);
  socket = new WebSocket(origin.replace(/^http/, "ws") + "/ws", passwordRequest);
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  const otherTab = await context.newPage();
  await otherTab.goto(origin + "/diagnostics");
  await otherTab.locator(".account-menu summary").waitFor();
  const independent = await browser.newContext();
  const signIn = await independent.request.post(origin + "/api/auth/login", {
    headers: { origin }, data: { password },
  });
  assert.ok(signIn.ok());
  await accountMenu.locator("summary").click();
  await accountMenu.getByRole("button", { name: "退出登录" }).click();
  await page.getByRole("heading", { name: "登录", exact: true }).waitFor();
  await page.locator("#session-notice").waitFor();
  assert.equal((await fetch(origin + "/api/health", passwordRequest)).status, 401);
  assert.equal((await (await fetch(origin + "/api/auth/status", passwordRequest)).json()).authenticated, false);
  if (socket.readyState !== WebSocket.CLOSED) await once(socket, "close", { signal: AbortSignal.timeout(3000) });
  assert.ok((await independent.request.get(origin + "/api/health")).ok());
  await independent.close();
  await otherTab.waitForURL(url => url.pathname === "/login" && url.searchParams.get("next") === "/diagnostics", {timeout: 3000});
  await otherTab.close();
  await page.goto(origin + "/codex");
  await page.waitForURL(url => url.searchParams.get("next") === "/codex");
  await page.getByRole("button", { name: "使用演示账号登录" }).click();
  await page.waitForURL(origin + "/diagnostics");
  await page.locator("#diagnostic-checks").waitFor();
  assert.equal(await page.locator("#app").count(), 0);

  const cookie = (await context.cookies()).find(item => item.name === "workbench_account_" + port);
  assert.ok(cookie?.httpOnly);
  assert.equal(cookie.sameSite, "Lax");
  const request = { headers: { cookie: `${cookie.name}=${cookie.value}`, origin } };
  assert.equal((await fetch(origin + "/api/health", request)).status, 200);
  assert.equal((await fetch(origin + "/api/health")).status, 401);
  assert.equal((await fetch(origin + "/api/health", { headers: { ...request.headers, origin: "http://another.test" } })).status, 401);
  const stream = await fetch(origin + "/api/events", { ...request, signal: AbortSignal.timeout(12_000) });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  await reader.read();
  socket = new WebSocket(origin.replace(/^http/, "ws") + "/ws", request);
  await once(socket, "open");
  const workbench = await context.newPage();
  await workbench.goto(origin);
  await workbench.locator(".account-menu summary").click();
  const logout = workbench.getByRole("button", { name: "退出登录" });
  await logout.waitFor();
  await Promise.all([
    once(socket, "close", { signal: AbortSignal.timeout(10_000) }),
    // The other tab must finish its own redirect before we navigate it again.
    page.waitForURL(url => url.pathname === "/login" && url.searchParams.get("next") === "/diagnostics"),
    workbench.locator("#session-notice").waitFor(),
    logout.click(),
  ]);
  await workbench.close();
  await page.goto(origin + "/codex");
  await page.waitForURL(url => url.searchParams.get("next") === "/codex");
  await page.getByRole("button", { name: "使用演示账号登录" }).waitFor();
  while (!(await reader.read()).done) { /* Drain existing events until the server closes the stream. */ }
  assert.equal((await fetch(origin + "/api/health", request)).status, 401);
  // Exercise the browser redirect and cancellation contract without contacting a provider.
  const oauth = await context.newPage();
  oauth.setDefaultTimeout(7500);
  const providers = ["feishu", "dingtalk"];
  await oauth.route("**/api/auth/status", route => route.fulfill({ json: {
    ...ready, methods: providers.map(provider => ({ provider, state: "ready" })),
  } }));
  const requests = [];
  await oauth.route("**/api/auth/*/start", route => {
    const request = route.request();
    requests.push([new URL(request.url()).pathname, request.postDataJSON()]);
    return route.fulfill({ json: { url: origin + "/login?next=/tasks&accountResult=cancelled" } });
  });
  await oauth.goto(origin + "/login?next=/tasks");
  for (const provider of providers) {
    await oauth.locator(`[data-login-provider="${provider}"]`).click();
    await oauth.locator("#login-feedback").waitFor();
    assert.deepEqual(requests.at(-1), [`/api/auth/${provider}/start`, {bind:false, returnTo:"/tasks"}]);
    assert.equal(await oauth.locator("#cloud-login").isVisible(), false);
    assert.equal(await oauth.locator("#instance-password").inputValue(), "");
    await oauth.reload();
  }
  await oauth.close();
  console.log("Dedicated login, instant preview account, isolated robot settings, and connection revocation passed.");
} catch (error) {
  if (browserErrors.length) console.error(browserErrors);
  if (serverLog) console.error(serverLog.split("\n").slice(0, 3).join("\n"));
  throw error;
} finally {
  socket?.terminate();
  await browser?.close();
  if (server.exitCode === null) {
    server.kill("SIGTERM");
    await once(server, "exit");
  }
  await rm(stateDirectory, { recursive: true, force: true, maxRetries: 5 }).catch(error => {
    console.warn("Could not remove the isolated account test directory:", error.message);
  });
}
