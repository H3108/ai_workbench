import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkbench } from "../../server/workbench/service.ts";
import { createGatewayService } from "../../server/workbench/gateway.ts";

const temporary: string[] = [];
test("model catalog retains successful data during a throttled refresh and isolates new connections", async () => {
  let now = 0;
  let status = 200;
  let requests = 0;
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return Response.json({ data: [{ id: "discovered" }] }, { status });
  }});
  const gateway = createGatewayService(async () => ({ data: [] }), undefined, () => {}, () => now);
  const configuration = { id: "first", baseUrl: provider.url.origin + "/v1", apiKey: "fixture", model: "default" };
  try {
    await gateway.setGateway(configuration);
    const expected = { model: "default", models: [{ id: "default" }, { id: "discovered" }] };
    expect(await gateway.gatewayModels()).toEqual(expected);
    now += 61_000;
    status = 429;
    expect(await Promise.all([gateway.gatewayModels(), gateway.gatewayModels()])).toEqual([expected, expected]);
    // Explicit model discovery reports throttling to the user.
    await expect(gateway.listCustomApiModels(configuration)).rejects.toThrow("HTTP 429");
    expect(await gateway.gatewayModels()).toEqual(expected);
    expect(requests).toBe(3);
    await gateway.setGateway({ ...configuration, id: "second", apiKey: "new-fixture" });
    expect(await gateway.gatewayModels()).toEqual({ model: "default", models: [{ id: "default" }] });
  } finally { await provider.stop(true); }
});
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup({ deviceLoginError, checkDeviceAuth, nativeModels = [] }: {
  deviceLoginError?: Error;
  checkDeviceAuth?: (url: string, init: RequestInit) => Promise<Response>;
  nativeModels?: Record<string, unknown>[];
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "ai-workbench-test-"));
  temporary.push(root);
  let account: "chatgpt" | "apiKey" | null = null;
  let nextTurn = "completed";
  let nextTurnError: { message: string; codexErrorInfo?: unknown } | undefined;
  let connected = true;
  const calls: string[] = [];
  const workbench = createWorkbench({
    connected: () => connected,
    projectDir: join(root, "workspace"),
    sshTarget: "dev@example.invalid",
    sshPort: 2200,
    gatewayFile: join(root, "custom-api.json"),
    checkDeviceAuth,
    async rpc(method, params) {
      calls.push(method);
      switch (method) {
        case "model/list":
          return { data: nativeModels };
        case "account/read":
          return { account: account && { type: account, email: "private@example.invalid" } };
        case "account/login/start":
          if (params.type === "apiKey") {
            if (params.apiKey !== "sk-test-fixture-only") throw new Error(`Rejected credential: ${params.apiKey}`);
            account = "apiKey";
            workbench.onNotification("account/updated");
            return { type: "apiKey" };
          }
          expect(params).toEqual({ type: "chatgptDeviceCode" });
          if (deviceLoginError) throw deviceLoginError;
          return {
            type: "chatgptDeviceCode", loginId: "login-internal",
            verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-CODE",
          };
        case "account/login/cancel":
          expect(params).toEqual({ loginId: "login-internal" });
          return { status: "canceled" };
        case "thread/start":
          expect(params.ephemeral).toBe(true);
          return { thread: { id: "verification" }, model: params.model ?? "native-model" };
        case "turn/start":
          queueMicrotask(() => workbench.onNotification("turn/completed", {
            threadId: "verification", turn: { id: "turn", status: nextTurn, error: nextTurnError },
          }));
          return { turn: { id: "turn" } };
        default:
          throw new Error(`Unexpected RPC ${method}`);
      }
    },
  });
  return {
    workbench, calls,
    signIn() {
      account = "chatgpt";
      workbench.onNotification("account/login/completed", { loginId: "login-internal", success: true });
      workbench.onNotification("account/updated");
    },
    failModel(error?: typeof nextTurnError) { nextTurn = "failed"; nextTurnError = error; },
    setConnected(value: boolean) {
      connected = value;
      if (!value) workbench.disconnected();
    },
    changeAccount(value: typeof account) {
      account = value;
    },
  };
}

test("device-code login stays separate from model verification and strips private account data", async () => {
  const { workbench, calls, signIn, failModel } = setup();
  expect(await workbench.codexEntryRedirect()).toBe("/setup");
  await Promise.all([workbench.startLogin(), workbench.startLogin()]);
  expect(calls.filter((method) => method === "account/login/start")).toHaveLength(1);
  expect((await workbench.status()).login).toEqual({ url: "https://auth.openai.com/codex/device", code: "TEST-CODE" });
  await workbench.cancelLogin();
  expect((await workbench.status()).login).toBeNull();
  await workbench.startLogin();
  signIn();
  const authorized = await workbench.status();
  expect(authorized.account).toBe("chatgpt");
  expect(authorized.model).toBe("unchecked");
  expect(await workbench.codexEntryRedirect()).toBe("/setup");
  expect(JSON.stringify(authorized)).not.toContain("private@");

  await Promise.all([workbench.verifyModel(), workbench.verifyModel()]);
  expect(calls.filter((method) => method === "turn/start")).toHaveLength(1);
  const verified = await workbench.status();
  expect(verified.model).toBe("ready");
  expect(verified.verification?.modelId).toBe("native-model");
  expect(verified.runtime?.platform).toBe(process.platform);
  expect(await workbench.codexEntryRedirect()).toBeNull();
  failModel();
  await workbench.verifyModel();
  expect((await workbench.status()).model).toBe("failed");
  expect(await workbench.codexEntryRedirect()).toBe("/diagnostics");
});

test("verification details expose only timing and an upstream HTTP status for the current credentials", async () => {
  const { workbench, failModel } = setup();
  await workbench.loginWithApiKey("sk-test-fixture-only");
  expect((await workbench.status()).verification).toBeNull();
  failModel({
    message: "Private provider response containing sk-private",
    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } },
  });
  await workbench.verifyModel();
  const failed = await workbench.status();
  expect(failed.model).toBe("failed");
  expect(failed.verification?.httpStatus).toBe(403);
  expect(failed.verification?.durationMs).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(Date.parse(failed.verification?.finishedAt ?? ""))).toBe(true);
  expect(JSON.stringify(failed)).not.toContain("sk-private");

  failModel({ message: "unexpected status 429 Too Many Requests" });
  await workbench.verifyModel();
  expect((await workbench.status()).verification?.httpStatus).toBe(429);
  failModel({ message: "private details", codexErrorInfo: "usageLimitExceeded" });
  await workbench.verifyModel();
  const quota = (await workbench.status()).verification;
  expect(quota?.reason).toBe("quota");
  expect(quota?.httpStatus).toBeUndefined();
  expect(JSON.stringify(quota)).not.toContain("private details");
  failModel({ message: "HTTP 429 rate_limit_exceeded" });
  await workbench.verifyModel();
  expect((await workbench.status()).verification).toMatchObject({ reason: "rate_limit", httpStatus: 429 });
  failModel({ message: "Model request timed out" });
  await workbench.verifyModel();
  const timeout = await workbench.status();
  expect(timeout.model).toBe("timeout");
  expect(timeout.verification?.httpStatus).toBeUndefined();
  expect(timeout.verification?.reason).toBeUndefined();

  workbench.onNotification("account/updated");
  const reset = await workbench.status();
  expect(reset.model).toBe("unchecked");
  expect(reset.verification).toBeNull();
});

test("a reset cancels the active verification and keeps late probe notifications private", async () => {
  let connected = true;
  let sequence = 0;
  const starts = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  const workbench = createWorkbench({
    connected: () => connected,
    projectDir: "",
    sshTarget: "",
    sshPort: 22,
    async rpc(method, params) {
      if (method === "account/read") return { account: { type: "apiKey" } };
      if (method === "thread/start") return { thread: { id: `probe-${++sequence}` } };
      if (method === "turn/start") {
        starts[sequence - 1].resolve(String(params.threadId));
        return { turn: { id: `turn-${sequence}` } };
      }
      throw new Error(`Unexpected RPC ${method}`);
    },
  });

  const first = workbench.verifyModel();
  const firstId = await starts[0].promise;
  connected = false;
  workbench.disconnected();
  await first;
  connected = true;
  expect((await workbench.status()).model).toBe("unchecked");

  const next = workbench.verifyModel();
  const nextId = await starts[1].promise;
  expect(workbench.onNotification("turn/completed", {
    threadId: firstId, turn: { status: "completed" },
  })).toBe(true);
  expect((await workbench.status()).model).toBe("checking");
  expect(workbench.onNotification("turn/completed", {
    threadId: nextId, turn: { status: "completed" },
  })).toBe(true);
  await next;
  expect((await workbench.status()).model).toBe("ready");
});

test("native account reads invalidate expired verification and permit recovery without an account notification", async () => {
  const { workbench, changeAccount, calls } = setup();
  await workbench.loginWithApiKey("sk-test-fixture-only");
  await workbench.verifyModel();
  expect(workbench.modelReadiness()).toBe("ready");
  changeAccount(null);
  const signedOut = await workbench.status();
  expect(signedOut.account).toBe("signed-out");
  expect(workbench.modelReadiness()).toBe("needs-account");
  expect(await workbench.codexEntryRedirect()).toBe("/setup");
  changeAccount("chatgpt");
  const restored = await workbench.status();
  expect(restored.account).toBe("chatgpt");
  expect(restored.model).toBe("unchecked");
  expect(restored.verification).toBeNull();
  expect(workbench.modelReadiness()).toBe("unchecked");
  await workbench.verifyModel();
  expect(workbench.modelReadiness()).toBe("ready");
  expect(calls.filter(method => method === "turn/start")).toHaveLength(2);
});

test("a regional device-code rejection is shown in the login state and does not change the selected gateway", async () => {
  const deviceLoginError = new Error("failed to request device code: device code request failed with status 403 Forbidden");
  const { workbench } = setup({
    deviceLoginError,
    async checkDeviceAuth(url, init) {
      expect(url).toBe("https://auth.openai.com/api/accounts/deviceauth/usercode");
      expect(init.headers).toBeUndefined();
      return Response.json({ error: { code: "unsupported_country_region_territory" } }, { status: 403 });
    },
  });
  await workbench.saveCustomApi({
    baseUrl: "https://vendor.example/v1", model: "vendor-model", apiKey: "gateway-fixture-token",
  });
  const login = workbench.startLogin();
  await expect(login).rejects.toHaveProperty("status", 403);
  await expect(login).rejects.toThrow("当前服务器出口所在地区不可用");
  const status = await workbench.status();
  expect(status.loginError).toContain("当前服务器出口所在地区不可用");
  expect(status.login).toBeNull();
  expect(status.account).toBe("customApi");

  const other = setup({
    deviceLoginError,
    checkDeviceAuth: async () => Response.json({ error: { code: "forbidden" } }, { status: 403 }),
  });
  await expect(other.workbench.startLogin()).rejects.toThrow("OpenAI 拒绝了设备码授权请求");
});

test("API-key login cancels a pending device code and reuses model verification without exposing the key", async () => {
  const { workbench, calls, signIn } = setup();
  await workbench.startLogin();
  await expect(workbench.loginWithApiKey("sk-test\ninvalid")).rejects.toThrow("请输入有效的 OpenAI API Key");
  await workbench.loginWithApiKey("  sk-test-fixture-only  ");
  const apiAuth = await workbench.status();
  expect(apiAuth.account).toBe("apiKey");
  expect(apiAuth.login).toBeNull();
  expect(apiAuth.model).toBe("unchecked");
  expect(JSON.stringify(apiAuth)).not.toContain("sk-test");
  expect(calls.filter((method) => method === "account/login/cancel")).toHaveLength(1);
  await workbench.verifyModel();
  expect((await workbench.status()).model).toBe("ready");

  await expect(workbench.loginWithApiKey("sk-test-provider-error")).rejects.toThrow("Codex 未能保存 API Key");
  await workbench.loginWithApiKey("sk-test-fixture-only");
  expect((await workbench.status()).model).toBe("unchecked");
  await workbench.startLogin();
  expect((await workbench.status()).login).not.toBeNull();
  signIn();
  expect((await workbench.status()).account).toBe("chatgpt");
});

test("checking project status leaves existing files alone and never populates an empty directory", async () => {
  const { workbench } = setup();
  const { project, desktop } = await workbench.status();
  if (!project) throw new Error("Expected the configured project");
  expect(project.ready).toBe(false);
  expect(readdirSync(project.directory)).toEqual([]);
  expect(desktop).toEqual({ target: "dev@example.invalid", port: 2200, project: project.directory });
  execFileSync("git", ["init", "-q"], { cwd: project.directory });
  writeFileSync(join(project.directory, "notes.txt"), "existing work");
  expect((await workbench.status()).project?.ready).toBe(true);
  expect(readFileSync(join(project.directory, "notes.txt"), "utf8")).toBe("existing work");
});

test("third-party settings expose the endpoint and model while keeping the key scoped to the selected provider", async () => {
  const { workbench, setConnected } = setup();
  const settings = { baseUrl: "https://vendor.example/v1/", model: "vendor-model", apiKey: "gateway-fixture-token" };
  await expect(workbench.saveCustomApi({ ...settings, baseUrl: "https://key@vendor.example/" })).rejects.toThrow("Base URL");
  await workbench.saveCustomApi(settings);
  const status = await workbench.status();
  expect(status.account).toBe("customApi");
  expect(status.gateway).toEqual({ baseUrl: "https://vendor.example/v1", model: "vendor-model", extraModels: [] });
  expect(JSON.stringify(status)).not.toContain(settings.apiKey);
  const firstId = workbench.gatewayModel()!.id;
  expect(workbench.gatewayOptions()?.config[`model_providers.${firstId}`]).toMatchObject({
    base_url: status.gateway?.baseUrl, experimental_bearer_token: settings.apiKey, requires_openai_auth: false,
  });
  await workbench.verifyModel();
  const verified = await workbench.status();
  expect(verified.model).toBe("ready");
  setConnected(false);
  expect(await workbench.codexEntryRedirect()).toBe("/diagnostics");
  setConnected(true);
  expect(await workbench.codexEntryRedirect()).toBeNull();
  expect((await workbench.status()).verification).toEqual(verified.verification);
  await workbench.saveCustomApi(settings);
  expect(workbench.gatewayModel()?.id).toBe(firstId);
  await workbench.saveCustomApi({ ...settings, extraModels: ["other-model", "other-model", settings.model] });
  expect((await workbench.status()).gateway?.extraModels).toEqual(["other-model"]);
  expect((await workbench.status()).model).toBe("ready");
  expect(workbench.gatewayModel()?.id).toBe(firstId);
  await workbench.saveCustomApi({ ...settings, model: "new-default-model" });
  expect((await workbench.status()).verification).toBeNull();
  expect(await workbench.codexEntryRedirect()).toBe("/setup");
  setConnected(false);
  setConnected(true);
  expect((await workbench.status()).model).toBe("unchecked");
  await workbench.verifyModel();
  await workbench.saveCustomApi({ ...settings, baseUrl: "https://other.example/v1" });
  expect(workbench.gatewayModel()?.id).not.toBe(firstId);
  expect((await workbench.status()).model).toBe("unchecked");
  await workbench.loginWithApiKey("sk-test-fixture-only");
  expect((await workbench.status()).gateway).toBeNull();
});

test("model discovery detects /v1 from a bare origin and preserves configured API prefixes", async () => {
  const { workbench } = setup();
  const apiKey = "model-list-fixture";
  const requests: string[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      const authorization = request.headers.get("authorization");
      if (authorization === "Bearer invalid-token-fixture") {
        return Response.json({ error: { message: "Invalid token (request id: private-provider-fixture)" } }, { status: 401 });
      }
      if (authorization !== `Bearer ${apiKey}`) return new Response(null, { status: 401 });
      if (path === "/models") return new Response(null, { status: 403 });
      if (path === "/v1/models") return Response.json({ data: [{ id: "provider-model" }, { id: "provider-model" }] });
      if (path === "/native/models") return Response.json({ data: [] });
      if (path === "/restricted/models") return new Response(null, { status: 403 });
      return new Response(null, { status: 404 });
    },
  });
  const baseUrl = provider.url.origin;
  try {
    await workbench.saveCustomApi({ baseUrl, apiKey, model: "provider-model" });
    expect(await workbench.listCustomApiModels({ baseUrl })).toEqual({
      baseUrl: baseUrl + "/v1", models: ["provider-model"],
    });
    expect(requests.splice(0)).toEqual(["/models", "/v1/models"]);
    await workbench.saveCustomApi({ baseUrl: baseUrl + "/v1", model: "provider-model" });
    expect((await workbench.status()).gateway).toEqual({ baseUrl: baseUrl + "/v1", model: "provider-model", extraModels: [] });
    await workbench.saveCustomApi({ baseUrl: baseUrl + "/v1", model: "default-model", extraModels: ["manual-model", "provider-model"] });
    const expected = { model: "default-model", models: [{ id: "default-model" }, { id: "manual-model" }, { id: "provider-model" }] };
    expect(await Promise.all([workbench.gatewayModels(), workbench.gatewayModels()])).toEqual([expected, expected]);
    expect(requests.splice(0)).toEqual(["/v1/models"]);

    expect(await workbench.listCustomApiModels({ baseUrl: baseUrl + "/native", apiKey }))
      .toEqual({ baseUrl: baseUrl + "/native", models: [] });
    expect(requests.splice(0)).toEqual(["/native/models"]);
    await expect(workbench.listCustomApiModels({ baseUrl, apiKey: "bad-key" })).rejects.toThrow("HTTP 401");
    expect(requests.splice(0)).toEqual(["/models", "/v1/models"]);
    await expect(workbench.listCustomApiModels({ baseUrl: baseUrl + "/v1", apiKey: "invalid-token-fixture" }))
      .rejects.toThrow(/^服务商判定令牌无效（HTTP 401）。请在该服务商控制台核对令牌状态，并重新复制有效的 API Key。$/);
    expect(requests.splice(0)).toEqual(["/v1/models"]);
    await expect(workbench.listCustomApiModels({ baseUrl: baseUrl + "/restricted", apiKey })).rejects.toThrow("HTTP 403");
    expect(requests.splice(0)).toEqual(["/restricted/models"]);
    await workbench.saveCustomApi({ baseUrl: baseUrl + "/restricted", apiKey, model: "default-model", extraModels: ["manual-model"] });
    expect(await workbench.gatewayModels()).toEqual({ model: "default-model", models: [{ id: "default-model" }, { id: "manual-model" }] });
    expect(requests).toEqual(["/restricted/models"]);
  } finally {
    await provider.stop(true);
  }
});

test("third-party models inherit reasoning only for exact Codex IDs without provider metadata", async () => {
  const high = { reasoningEffort: "high" };
  const ultra = { reasoningEffort: "ultra" };
  const { workbench, calls } = setup({
    nativeModels: ["gpt-6.2-sol", "gpt-6-luna", "gpt-6-sol", "not-in-gateway"].map(model => ({
      model, supportedReasoningEfforts: [high, ultra], defaultReasoningEffort: "high",
    })),
  });
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({ data: [
      { id: "gpt-6.2-sol" },
      { id: "gpt-6-luna", supported_reasoning_efforts: ["low"] },
      { id: "gpt-6-sol", supported_reasoning_efforts: [] },
      { id: "alias/gpt-6.2-sol" },
    ] }),
  });
  try {
    await workbench.saveCustomApi({ baseUrl: provider.url.origin + "/v1", apiKey: "fixture", model: "gpt-6.2-sol" });
    const [catalog] = await Promise.all([workbench.gatewayModels(), workbench.gatewayModels()]);
    expect(catalog?.models).toEqual([
      { id: "gpt-6.2-sol", supportedReasoningEfforts: [high, ultra], defaultReasoningEffort: "high" },
      { id: "gpt-6-luna", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { id: "gpt-6-sol", supportedReasoningEfforts: [] },
      { id: "alias/gpt-6.2-sol" },
    ]);
    expect(calls.filter(method => method === "model/list")).toHaveLength(1);
  } finally {
    await provider.stop(true);
  }
});
