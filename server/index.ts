import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, extname } from "node:path";
import { createServer } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { bridgePaths, type ApprovalSnapshot, type WorkspaceConfig, type Params } from "../shared/contracts";
import { createCodexClient } from "./codex/client";
import { createAgentRuntime } from './codex/agent-runtime';
import { createThreadRegistry } from "./codex/threads";
import { createTaskService } from "./codex/tasks";
import { createThreadListCache } from "./codex/thread-list-cache";
import { createSubmissionReceipts } from "./web/submissions";
import { createEventRouter } from "./codex/events";
import { createDiffRecorder } from "./review/recorder";
import { createRealtime } from "./web/realtime";
import { createBridge } from "./web/bridge";
import { isDirectory } from "./workspace/folder-service.ts";
import { reviewRoutes } from "./review/routes";
import { ReviewDiffStore } from "./review/review-state.ts";
import { workspaceRoutes } from "./workspace/routes";
import { createAttachmentLifecycle } from "./workspace/attachment-lifecycle";
import { createWorkbench } from "./workbench/service.ts";
import { claimWorkbenchInstance } from "./workbench/instance-lock";
import { createWorkspaces } from "./workspace/workspaces";
import { createHttpMetrics, createMetrics } from "./web/metrics";
import { effectiveMemoryUsage, resourceLimits } from "./workbench/resource-limits";
import { trimFileSearchCache } from "./workspace/file-search";
import { createImageThumbnails } from "./workspace/image-thumbnail";
import { createStorageUsage } from "./operations/storage-usage";
import { logFailure } from "./diagnostics";
import { createWebAssets } from "./web/assets";
import { imRoutes } from "./im/routes";
import { createIm } from "./im/service";
import { createCodexTaskRunner } from "./codex/task-runner";
import { createHistory } from "./operations/history";
import { createMonitor } from "./operations/monitor";
import { operationsRoutes } from "./operations/routes";
import { createSchedules } from "./codex/schedules";
import { createAuth } from "./auth/routes";
import { isAllowedBrowserRpcMethod, resolveSafeRegularFile, unauthorizedResponse } from "./auth/server-security.ts";
import { readJsonBody, sendError, sendJson } from "./web/http";
import { workbenchRoutes } from "./workbench/routes";
import { createAccountIdentityLoader, resolveAccountIdentity } from "./accounts/profile-service";
import { profileRoutes } from "./accounts/profile-routes";
import packageInfo from "../package.json";

declare const WORKBENCH_BUILD_ID: string;
declare const WORKBENCH_BUILT_AT: string;
const build = {
  version: packageInfo.version,
  id: typeof WORKBENCH_BUILD_ID === "undefined" ? null : WORKBENCH_BUILD_ID,
  builtAt: typeof WORKBENCH_BUILT_AT === "undefined" ? null : WORKBENCH_BUILT_AT,
};

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 7878);
const appRoot = resolve(import.meta.dir, "..");
const workbenchData = resolve(process.env.AI_WORKBENCH_STATE_DIR || join(appRoot, ".workbench"));
const instanceCodexHome = join(workbenchData, "codex");
const codexHome = resolve(process.env.AI_WORKBENCH_CODEX_HOME || instanceCodexHome);
mkdirSync(workbenchData, { recursive: true, mode: 0o700 });
const instanceLock = claimWorkbenchInstance(workbenchData);
mkdirSync(codexHome, { recursive: true, mode: 0o700 });
const auth = createAuth(host, port, workbenchData, instanceCodexHome);
const {authorized, healthAuthorized, handleAuth, publicOrigin, localhostOnly} = auth;
const serviceHome = resolve(homedir());
const hasServiceHome = isDirectory(serviceHome);
const homeDir = hasServiceHome ? realpathSync.native(serviceHome) : serviceHome;
const managedProjectsDir = join(workbenchData, "projects");
mkdirSync(managedProjectsDir, { recursive: true });
const defaultCwd = process.env.AI_WORKBENCH_PROJECT_DIR ? resolve(process.env.AI_WORKBENCH_PROJECT_DIR) : "";
const projectless = !defaultCwd;
const sshPort = Number(process.env.AI_WORKBENCH_SSH_PORT || 22);
if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw new Error("AI_WORKBENCH_SSH_PORT must be between 1 and 65535");
const attachmentRoot = resolve(process.env.AI_WORKBENCH_ATTACHMENT_DIR || join(appRoot,"tmp"));
const sampleMetrics=createMetrics(workbenchData);

let shuttingDown = false;
let httpClosed = false;
let finalizing = false;
const client = createCodexClient({
  directory: workbenchData, codexHome,
  onReady(info) {
    codexProtocol = info;
    tasks.reset(typeof info.codexHome === "string" ? info.codexHome : codexHome);
    realtime.broadcast({type: "bridge/status", status: "connected", info});
  },
  onEvent: message => events.receive(message),
  onDisconnect(code, signal) {
    codexProtocol = null;
    events.clear();
    history.disconnected();
    im.disconnected();
    workbench.disconnected();
    tasks.reset();
    accountLoader.invalidate();
    reviewDiffs.clear();
    if (shuttingDown) maybeFinishShutdown();
    else realtime.broadcast({type: "bridge/status", status: "disconnected", code, signal});
  },
});
const {request, connected} = client;
const accountLoader = createAccountIdentityLoader(async (refresh) => {
  const account = await request("account/read", { refreshToken: refresh });
  return resolveAccountIdentity(account, join(codexHome, "auth.json"));
});
const workbench = createWorkbench({
  rpc: request,
  connected,
  projectDir: defaultCwd,
  verificationDirectory: managedProjectsDir,
  sshTarget: process.env.AI_WORKBENCH_SSH_TARGET || "",
  sshPort,
  build,
  gatewayFile: join(workbenchData, "custom-api.json"),
});
const canonicalStateDir = realpathSync.native(workbenchData);
const taskRoot = join(canonicalStateDir, "standalone");
const localSourceRoot = localhostOnly && process.env.AI_WORKBENCH_WATCH_FRONTEND === "1"
  ? realpathSync.native(appRoot)
  : null;
const workspaces = createWorkspaces({
  defaultPath: defaultCwd,
  home: homeDir,
  stateDir: canonicalStateDir,
  managedProjectsDir: join(canonicalStateDir, "projects"),
  taskRoot,
  configured: process.env.AI_WORKBENCH_PROJECT_ROOTS || "",
  fallbackRoots: !defaultCwd
    ? [
        ...(hasServiceHome ? [homeDir] : []),
        ...(localSourceRoot ? [localSourceRoot] : []),
        ...(!hasServiceHome || readdirSync(managedProjectsDir, { withFileTypes: true }).some(entry => entry.isDirectory())
          ? [managedProjectsDir] : []),
      ]
    : [],
  privateDirectories: [
    realpathSync.native(codexHome), join(canonicalStateDir, "codex"), join(canonicalStateDir, "accounts"),
    join(canonicalStateDir, "im"), join(homeDir, ".codex"), join(homeDir, ".ssh"),
  ],
});
const projectLocations: WorkspaceConfig["projectLocations"] = workspaces.locations.map(path => ({
  path,
  kind: path === localSourceRoot ? "source"
    : path === homeDir ? "home"
    : path === join(canonicalStateDir, "projects") ? "managed"
    : "folder",
}));
const browseRoots = workspaces.roots;

const threads = createThreadRegistry(request, workspaces);
const reviewDiffs = new ReviewDiffStore();
const recorder = createDiffRecorder(reviewDiffs, id => threads.get(id)?.cwd);
const agentRuntime = createAgentRuntime({
  historyPath: join(canonicalStateDir, 'runtime.sqlite'),
  settingsPath: join(canonicalStateDir, 'runtime-settings.json'),
});
const tasks = createTaskService({ request, workspaces, workbench, threads, recorder, codexHome,
  taskRoot, homeDir, attachmentRoot, runtimeTools: () => agentRuntime.tools });
const imRunner = (cwd: string) => createCodexTaskRunner((method, params) => tasks.execute(method, params, "im", cwd),
  cwd, () => connected() && workspaces.allowsThread(cwd) && workspaces.threadDirectory(cwd) === cwd);
const im = createIm({
  modelState: workbench.modelReadiness,
  pausedPlatforms: process.env.AI_WORKBENCH_PAUSED_BOTS?.split(",").map(name => name.trim().toLowerCase()),
  directory: join(workbenchData, "im"), project: workspaces.defaultCwd, publicOrigin,
  runner: workspaces.defaultCwd ? imRunner(workspaces.defaultCwd) :
    createCodexTaskRunner(request, "", connected),
  runnerForProject: imRunner,
  ...(!workspaces.fixedProject && !process.env.AI_WORKBENCH_PROJECT_DIR ? {
    standalone: {
      create: workspaces.createTaskDirectory,
      allowed: (cwd: string) => workspaces.isTaskDirectory(cwd) && workspaces.allowsThread(cwd),
      allowedHistory: workspaces.allowsThread,
    },
  } : {}),
  respond: response => events.respond(response),
  attachmentRoot,
  listProjects: async () => {
    const result = await tasks.execute("host/project/list", {});
    return (result.data ?? []).flatMap((item: { name: string; roots: string[] }) => item.roots.map(cwd => ({ cwd, name: item.name })));
  },
});
const history = createHistory(canonicalStateDir, {
  defaultCwd: workspaces.defaultCwd, directory: workspaces.threadDirectory,
  execute: tasks.execute, cancelIm: im.cancelTask, imCheck: im.checkFailures, resolveIm: im.resolveTask, connected,
});
const events = createEventRouter({
  runtime: agentRuntime,
  history,
  threads, tasks, im, workbench, recorder, reviewDiffs, send: client.send,
  invalidateAccount: accountLoader.invalidate, broadcast: event => {
    if (event.type === 'bridge/status' || event.type === 'codex/notification' && /^(?:thread\/(?:started|name\/updated|archived|unarchived|status\/changed|project\/updated)|turn\/(?:started|completed)|project\/changed)$/.test(event.payload.method)) threadLists.invalidate();
    realtime.broadcast(event);
  },
});
const schedules = createSchedules(history, workspaces.threadDirectory, tasks.execute, connected, {
  state: workbench.modelReadiness,
  verify: workbench.verifyForSchedule,
}, Date.now, (record, job) => {
  const labels: Record<string, string> = { completed: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断" };
  im.publishNotice(`schedule:${record.id}`, `自动化任务${labels[record.status] ?? record.status}\n${job.prompt.slice(0, 160)}${record.result ? `\n${record.result}` : ""}${publicOrigin && record.threadId ? `\n详情 ${publicOrigin}/codex?thread=${encodeURIComponent(record.threadId)}` : ""}`, record.cwd);
});
const submissions = createSubmissionReceipts(join(canonicalStateDir, 'submissions.sqlite'));
const threadLists = createThreadListCache(params => tasks.execute('thread/list', params));
const attachments = createAttachmentLifecycle(join(canonicalStateDir, 'attachments.sqlite'), attachmentRoot);
const dispatchBrowserMessage = createBridge(
  (method, params) => submissions.execute(method, params, executeBrowserTask),
  events.respond,
);
async function executeBrowserTask(method: string, params: import('../shared/contracts').Params) {
    if (method === 'host/runtime/cancel') return events.cancelRuntime(params.requestId, params.threadId);
    if (method === 'host/runtime/reconnect') {
      if (typeof params.threadId !== 'string' || !params.threadId) throw new Error('Invalid thread id');
      await threads.directory(params.threadId);
      await agentRuntime.closeThread(params.threadId);
      return { reconnected: true, availability: agentRuntime.availability };
    }
    if (method === 'host/runtime/settings/read') return agentRuntime.settings();
    if (method === 'host/runtime/settings/save') return agentRuntime.updateSettings(params);
    if (method === 'thread/list' && typeof params.webuiListRevision === 'string') {
        if (params.limit === 50 && !params.cursor && !params.attachedToThreadId) return threadLists.list(params);
        const { webuiListRevision: _, ...input } = params;
        params = input;
    }
    if (method.startsWith("host/schedule/") && isAllowedBrowserRpcMethod(method))
      return schedules.manage(method, params);
    if (['turn/start', 'turn/steer', 'thread/queue/add', 'thread/queue/update'].includes(method)) attachments.retain(params.input);
    const result = await tasks.execute(method, params);
    if (['turn/interrupt', 'thread/delete', 'thread/archive'].includes(method) && typeof params.threadId === 'string')
      await agentRuntime.closeThread(params.threadId);
    if (/^(?:thread\/(?:start|archive|unarchive|name\/set|delete|fork)|turn\/start|host\/project\/(?:add|update|remove|archive-threads))$/.test(method)) threadLists.invalidate();
    if (method === "turn/start" && typeof params.threadId === "string") {
      const cwd = threads.get(params.threadId)?.cwd;
      if (cwd) history.submitted(cwd, params, result?.turn);
    }
    return result;
}
const realtime = createRealtime(auth, workspaces, connected, dispatchBrowserMessage);
const httpMetrics = createHttpMetrics();
const thumbnails = createImageThumbnails();
const storageUsage = createStorageUsage(canonicalStateDir, codexHome, attachmentRoot);
let pressureReclaims = 0;
let lastReclaim = -Infinity;
let memoryPressure = 0;
let codexProtocol: Params | null = null;
async function checkResources() {
  const metrics = await sampleMetrics(client.metrics().appServerPid);
  memoryPressure = effectiveMemoryUsage(metrics.rssBytes, metrics.appServerRssBytes, metrics.hostFreeBytes, metrics.hostTotalBytes);
  if (!shuttingDown && memoryPressure >= .85 && Date.now() - lastReclaim >= 60_000) {
    lastReclaim = Date.now();
    pressureReclaims++;
    tasks.trimCaches();
    threadLists.trim();
    trimFileSearchCache();
    thumbnails.trim();
    Bun.gc(false);
  }
  return metrics;
}
const resourceTimer = setInterval(() => { void checkResources().catch(() => {}); }, 15000);
resourceTimer.unref();
let maintenance: ReturnType<typeof Bun.spawn> | undefined;
let lastDatabaseMaintenanceAt: number | null = null;
function maintain() {
  if (shuttingDown || maintenance) return;
  try {
    submissions.compact();
    const entry = typeof WORKBENCH_PREBUILT !== 'undefined' && WORKBENCH_PREBUILT
      ? join(appRoot, 'dist', 'database-maintenance.js') : join(appRoot, 'server', 'operations', 'database-maintenance.ts');
    const worker = Bun.spawn([process.execPath, entry, canonicalStateDir], { stdout: 'ignore', stderr: 'ignore' });
    maintenance = worker;
    void worker.exited.then(code => { if (code === 0) lastDatabaseMaintenanceAt = Date.now(); })
      .catch(error => logFailure('database.maintenance', error))
      .finally(() => { if (maintenance === worker) maintenance = undefined; });
  } catch (error) { logFailure('database.maintenance', error); }
}
declare const WORKBENCH_PREBUILT: boolean;
const maintenanceTimer = setInterval(maintain, 60 * 60 * 1000);
maintenanceTimer.unref();
const firstMaintenance = setTimeout(maintain, 60_000);
firstMaintenance.unref();
const readMetrics = async () => {
  const codex = client.metrics();
  return {
    ...await checkResources(), ...realtime.metrics(), ...httpMetrics.read(),
    ...events.metrics(), ...im.metrics(), ...history.metrics(), ...codex, ...agentRuntime.metrics(), codexProtocol, ...tasks.metrics(), resourceLimits,
    storageUsage: storageUsage(), memoryPressure: Math.round(memoryPressure * 100), pressureReclaims, lastDatabaseMaintenanceAt,
  };
};
const monitor = createMonitor(history.db, async () => ({
  ...await readMetrics(),
  modelState: workbench.modelReadiness(),
  modelVerifiedAt: workbench.modelVerifiedAt(),
  bots: im.botStatuses(),
}), history.counts);
const handleOperations = operationsRoutes(history, monitor, schedules);
const handleIm = imRoutes(im, readJsonBody);

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
};

// Start Codex while Bun prepares the browser bundles. The HTTP listener is still gated on assets.
client.start();
const assets = await createWebAssets(appRoot, process.env.AI_WORKBENCH_WATCH_FRONTEND === "1").catch(error => {
  client.stop(true);
  throw error;
});
const handleReview = reviewRoutes(reviewDiffs, async id => workspaces.threadDirectory((await threads.read(id)).cwd));
const handleProfile = profileRoutes(accountLoader);
const handleWorkbench = workbenchRoutes(workbench);
const handleWorkspace = workspaceRoutes(workspaces, homeDir, attachmentRoot, attachments, thumbnails);

const server = createServer(async (req, res) => {
  if (shuttingDown) return sendError(res, 503, 'Service restarting. Please retry shortly.', { 'retry-after': '5', connection: 'close' });
  let url: URL;
  try { url = new URL(req.url || "/", "http://localhost"); }
  catch {
    sendJson(res, 400, { error: "Invalid request URL" });
    return;
  }
  httpMetrics.observe(req, res, url.pathname);
  let appPath = url.pathname;
  try { appPath = decodeURIComponent(appPath); } catch { /* Static asset lookup rejects malformed paths. */ }
  const appRoute = (req.method === "GET" || req.method === "HEAD") &&
    (appPath === "/codex" || appPath === "/index.html" || /^\/settings(?:\/[^/]+)?\/?$/.test(appPath));
  const workbenchPage = ["/", "/setup", "/diagnostics", "/accounts", "/automation", "/monitoring", "/tasks"].includes(url.pathname);
  const workbenchAssetPath = workbenchPage ? "/workbench.html" : url.pathname === "/login" ? "/login.html" : url.pathname;
  const workbenchAsset = req.method === "GET" || req.method === "HEAD" ? assets.workbench(workbenchAssetPath) : undefined;
  if (workbenchAsset) {
    assets.respond(req, res, workbenchAssetPath, workbenchAsset, {
      "content-type": mime[extname(workbenchAssetPath)],
      "content-security-policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "referrer-policy": "no-referrer",
    });
    return;
  }
  if (url.pathname.startsWith("/api/auth/") && await handleAuth(req, res, url)) return;
  if (url.pathname === "/api/healthz") {
    if (req.method !== "GET" && req.method !== "HEAD")
      return sendError(res, 405, "Method not allowed", { allow: "GET, HEAD" });
    if (!healthAuthorized(req)) return unauthorizedResponse(res);
    res.setHeader("cache-control", "no-store");
    return sendJson(res, 200, { ok: true, codex: connected(), version: build.version, build });
  }
  if (!authorized(req)) {
    const loginPath = appRoute ? "/index.html" : url.pathname;
    const loginAsset = assets.login(loginPath);
    if (loginAsset) {
      assets.respond(req, res, loginPath, loginAsset, { "content-type": mime[extname(loginPath)],
        ...(loginPath === "/index.html" ? { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" } : {}) });
      return;
    }
    if (url.pathname.startsWith("/api/workbench/")) sendError(res, 401, "Authentication required");
    else unauthorizedResponse(res);
    return;
  }
  if (appRoute || appPath === "/index.html") {
    const location = await workbench.codexEntryRedirect();
    if (location) {
      res.writeHead(303, { location, "cache-control": "no-store" });
      res.end();
      return;
    }
  }
  if (url.pathname === "/api/im" || url.pathname.startsWith("/api/im/")) {
    await handleIm(req, res, url);
    return;
  }
  if (url.pathname.startsWith("/api/workbench/")) {
    await handleWorkbench(req, res, url);
    return;
  }
  if (url.pathname === bridgePaths.approvals) {
    if (req.method !== "GET") return sendError(res, 405, "Method not allowed", {allow:"GET"});
    const threadId = url.searchParams.get("threadId") || "";
    if (!threadId) return sendError(res, 400, "Missing thread id");
    if (events.approvalsFor(threadId).length) {
      try { await threads.directory(threadId); }
      catch { return sendError(res, 404, "Thread is unavailable"); }
    }
    // Re-read after directory validation in case another page answered while waiting.
    return sendJson(res, 200, { approvals: events.approvalsFor(threadId) } satisfies ApprovalSnapshot);
  }
  if (url.pathname === "/api/automation" || url.pathname === "/api/monitoring" || url.pathname === "/api/tasks" || url.pathname.startsWith("/api/tasks/"))
    return handleOperations(req, res, url);
  if (url.pathname === bridgePaths.events) return realtime.events(req, res);
  if (url.pathname === "/api/events/subscription") return realtime.subscribeEvents(req, res);
  if (url.pathname === bridgePaths.rpc || url.pathname === bridgePaths.respond) {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json; charset=utf-8", allow: "POST" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const message = url.pathname === bridgePaths.rpc
        ? { type: "rpc", id: payload.id, method: payload.method, params: payload.params || {} }
        : { type: payload.error ? "codex/error" : "codex/response", requestId: payload.requestId, result: payload.result, error: payload.error };
      const reply = await dispatchBrowserMessage(message);
      sendJson(res, 200, reply);
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (url.pathname === "/api/metrics" && req.method==="GET") {
    res.setHeader("cache-control","no-store");
    return sendJson(res,200,await readMetrics());
  }
  if (url.pathname === "/api/health") {
    sendJson(res, 200, { ok: true, codex: connected(), version: build.version, build });
    return;
  }
  if (url.pathname === bridgePaths.config) {
    sendJson(res, 200, {
      home: homeDir, defaultCwd: workspaces.defaultCwd, reviewRoot: workspaces.defaultCwd,
      projectless, fixedProject: workspaces.fixedProject, projectRoots: browseRoots, projectLocations,
      conditionalThreadSnapshots: true,
      conditionalThreadLists: true,
      agentRuntime: {
        browser: Boolean(agentRuntime.settings().availability.browser && agentRuntime.settings().browserEnabled),
        computer: Boolean(agentRuntime.settings().availability.computer && agentRuntime.settings().computerEnabled),
      },
      codexProtocol: codexProtocol ? {
        userAgent: typeof codexProtocol.userAgent === 'string' ? codexProtocol.userAgent : undefined,
        platformFamily: typeof codexProtocol.platformFamily === 'string' ? codexProtocol.platformFamily : undefined,
        platformOs: typeof codexProtocol.platformOs === 'string' ? codexProtocol.platformOs : undefined,
        dynamicTools: true,
      } : undefined,
    } satisfies WorkspaceConfig);
    return;
  }
  if (url.pathname === '/api/runtime/frame') {
    if (req.method !== 'GET') return sendError(res, 405, 'Method not allowed', { allow: 'GET' });
    const threadId = url.searchParams.get('threadId') || '';
    const kind = url.searchParams.get('kind');
    if (!threadId || (kind !== 'browser' && kind !== 'computer')) return sendError(res, 400, 'Invalid runtime frame request');
    try { await threads.directory(threadId); } catch { return sendError(res, 404, 'Thread is unavailable'); }
    res.setHeader('cache-control', 'no-store');
    return sendJson(res, 200, { frame: agentRuntime.frame(threadId, kind) ?? null });
  }
  if (url.pathname === '/api/runtime/history') {
    if (req.method !== 'GET') return sendError(res, 405, 'Method not allowed', { allow: 'GET' });
    const threadId = url.searchParams.get('threadId') || '';
    if (!threadId) return sendError(res, 400, 'Missing thread id');
    try { await threads.directory(threadId); } catch { return sendError(res, 404, 'Thread is unavailable'); }
    res.setHeader('cache-control', 'no-store');
    return sendJson(res, 200, { operations: events.runtimeHistory(threadId) });
  }
  if (await handleWorkspace(req, res, url)) return;
  if (url.pathname === "/api/account" || url.pathname === "/api/account/avatar") {
    await handleProfile(req, res, url);
    return;
  }
  if (url.pathname === "/api/review/patch") {
    await handleReview(req, res);
    return;
  }
  if (url.pathname.startsWith("/vendor/katex/")) {
    let relative;
    try { relative = decodeURIComponent(url.pathname.slice("/vendor/katex/".length)); }
    catch { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("Not found"); return; }
    const katexDir = resolve(appRoot, "node_modules/katex/dist");
    const file = resolveSafeRegularFile(katexDir, relative);
    if (!file) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("Not found"); return;
    }
    res.writeHead(200, { "content-type": mime[extname(file)] || "application/octet-stream", "cache-control": "public, max-age=86400" });
    res.end(readFileSync(file));
    return;
  }
  if (url.pathname === "/vendor/xterm/xterm.css") {
    const xtermDir = resolve(appRoot, "node_modules/@xterm/xterm/css");
    const file = resolveSafeRegularFile(xtermDir, "xterm.css");
    if (!file) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("Not found"); return;
    }
    res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=86400" });
    res.end(readFileSync(file));
    return;
  }
  const assetPath = appRoute || url.pathname === "/" ? "/index.html" : url.pathname;
  const asset = assetPath === "/index.html" ? assets.authorizedIndex() : assets.read(assetPath);
  if (!asset) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  assets.respond(req, res, assetPath, asset, { "content-type": mime[extname(assetPath)] || "application/octet-stream",
    ...(assetPath === "/index.html" ? { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" } : {}) });
});

realtime.attach(server);
server.listen(port, host, () => {
  console.log(`AI Workbench listening on http://${host}:${port}`);
  if (!localhostOnly) {
    const addresses = Object.values(networkInterfaces()).flat().filter((entry): entry is NonNullable<typeof entry> => !!entry && entry.family === "IPv4" && !entry.internal);
    for (const entry of addresses) console.log(`LAN: http://${entry.address}:${port} (authentication required)`);
  }
});

function maybeFinishShutdown() {
  if (!shuttingDown || !httpClosed || client.running() || finalizing) return;
  finalizing = true;
  void submissions.drain().finally(() => {
    im.close();
    history.close();
    attachments.close();
    submissions.close();
    auth.close();
    instanceLock.close();
    process.exit(0);
  });
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(resourceTimer);
  clearInterval(maintenanceTimer);
  clearTimeout(firstMaintenance);
  maintenance?.kill();
  im.pause();
  schedules.close();
  monitor.close();
  realtime.close();
  agentRuntime.close();
  client.stop();
  server.close(() => { httpClosed = true; maybeFinishShutdown(); });
  server.closeIdleConnections?.();
  const forceExit = setTimeout(() => {
    client.stop(true);
    server.closeAllConnections?.();
    process.exit(0);
  }, 10000);
  forceExit.unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
