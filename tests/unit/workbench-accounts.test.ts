import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountError, createAccounts, readMockLanOrigin, readPublicOrigin } from "../../server/accounts/service";

const origin = "https://workbench.example.test";
const app = { clientId: "owner-app", clientSecret: "an-app-secret" };
const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(close => close()); });

function req(cookie?: string, headers = {}, method = "POST") {
  return { headers: { host: "workbench.example.test", origin, cookie, ...headers }, method } as IncomingMessage;
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "workbench-accounts-"));
  const calls: { endpoint: string; options?: RequestInit }[] = [];
  let now = 1000;
  let subject = "first-owner";
  const accounts = createAccounts({
    directory, origin, mockOrigin: null, now: () => now,
    request: (async (url: string, options?: RequestInit) => {
      calls.push({ endpoint: url, options });
      switch (url) {
        case "https://open.feishu.cn/open-apis/authen/v2/oauth/token": return Response.json({ code: 0, access_token: "feishu-token" });
        case "https://open.feishu.cn/open-apis/authen/v1/user_info": return Response.json({ code: 0, data: { open_id: subject, name: "Owner" } });
        case "https://api.dingtalk.com/v1.0/oauth2/userAccessToken": return Response.json({ accessToken: "dingtalk-token" });
        case "https://api.dingtalk.com/v1.0/contact/users/me": return Response.json({ unionId: subject, nick: "Owner" });
        default: throw new Error("Unexpected OAuth endpoint");
      }
    }) as typeof fetch,
  });
  cleanup.push(() => rmSync(directory, { recursive: true }), () => accounts.close());
  return {
    accounts, calls, directory,
    setSubject: (value: string) => { subject = value; },
    advance: (ms: number) => { now += ms; },
  };
}

const cookiePair = (cookie: string) => cookie.split(";", 1)[0];
type Provider = "feishu" | "dingtalk";

function finish(accounts: ReturnType<typeof createAccounts>, provider: Provider, flow: { url: string; cookie: string }, cookie = cookiePair(flow.cookie)) {
  const codeParameter = provider === "feishu" ? "code" : "authCode";
  const state = new URL(flow.url).searchParams.get("state")!;
  return accounts.complete(req(cookie, { origin: undefined }, "GET"), provider, new URLSearchParams({ [codeParameter]: "test-code", state }));
}

for (const provider of ["feishu", "dingtalk"] as const) {
  test(`${provider} configures, binds and signs in only the owner via the provider OAuth contract`, async () => {
    const { accounts, calls, directory, setSubject } = fixture();
    const settings = accounts.configure(req(), provider, app);
    expect(JSON.stringify(settings)).not.toContain(app.clientSecret);
    expect(accounts.publicStatus(req()).methods.find(method => method.provider === provider)?.state).toBe("unbound");
    expect(() => accounts.start(req(), provider, { bind: true }, false)).toThrow(AccountError);
    const bind = accounts.start(req(), provider, { bind: true }, true);
    const authorization = new URL(bind.url);
    expect(authorization.origin).toBe(provider === "feishu" ? "https://accounts.feishu.cn" : "https://login.dingtalk.com");
    expect(authorization.searchParams.get("redirect_uri")).toBe(`${origin}/api/auth/${provider}/callback`);
    expect(bind.cookie).toContain("SameSite=Lax");
    expect(bind.cookie).toContain("Secure");
    await expect(finish(accounts, provider, bind, "")).rejects.toThrow(AccountError);
    expect((await finish(accounts, provider, bind)).destination).toBe(`/accounts?provider=${provider}&accountResult=bound`);
    await expect(finish(accounts, provider, bind)).rejects.toThrow(AccountError);
    expect(accounts.publicStatus(req()).methods.find(method => method.provider === provider)?.state).toBe("ready");
    const requestBody = JSON.parse(String(calls[0].options?.body));
    expect(requestBody).toMatchObject(provider === "feishu"
      ? { code: "test-code", grant_type: "authorization_code", client_id: app.clientId, client_secret: app.clientSecret }
      : { code: "test-code", grantType: "authorization_code", clientId: app.clientId, clientSecret: app.clientSecret });
    expect(calls[1].options?.headers).toEqual(provider === "feishu"
      ? { authorization: "Bearer feishu-token" } : { "x-acs-dingtalk-access-token": "dingtalk-token" });

    setSubject("different-person");
    const other = await finish(accounts, provider, accounts.start(req(), provider, {}, false));
    expect(other.destination).toBe("/login?accountResult=owner");
    expect(other.cookies).toHaveLength(1);

    setSubject("first-owner");
    const signedIn = await finish(accounts, provider, accounts.start(req(), provider, { returnTo: "/codex" }, false));
    expect(signedIn.destination).toBe("/codex");
    const sessionCookie = cookiePair(signedIn.cookies[1]);
    const session = accounts.session(req(sessionCookie))!;
    expect(session.key).toBeTruthy();
    expect(session).toMatchObject({ provider, name: "Owner" });
    expect(accounts.session(req(sessionCookie, { origin: "https://other.example.test" }))).toBeNull();
    const restarted = createAccounts({ directory, origin, mockOrigin: null, now: () => 1000 });
    cleanup.push(() => restarted.close());
    expect(restarted.session(req(sessionCookie))).toEqual(session);
    expect(restarted.publicStatus(req()).methods.find(method => method.provider === provider)?.state).toBe("ready");
    expect(accounts.logout(req(sessionCookie))[0]).toContain("Max-Age=0");
    expect(accounts.sessionActive(session.key)).toBe(false);
  });
}

test("discards expired flows and callbacks to a replaced application", async () => {
  const { accounts, advance } = fixture();
  accounts.configure(req(), "feishu", app);
  const expired = accounts.start(req(), "feishu", { bind: true }, true);
  advance(600_001);
  await expect(finish(accounts, "feishu", expired)).rejects.toThrow(AccountError);
  const replaced = accounts.start(req(), "feishu", { bind: true }, true);
  accounts.configure(req(), "feishu", { ...app, clientSecret: "rotated" });
  expect((await finish(accounts, "feishu", replaced)).destination).toBe("/accounts?provider=feishu&accountResult=changed");

  const bound = accounts.start(req(), "feishu", { bind: true }, true);
  await finish(accounts, "feishu", bound);
  const login = await finish(accounts, "feishu", accounts.start(req(), "feishu", { returnTo: "//another.test" }, false));
  expect(login.destination).toBe("/");
  const session = accounts.session(req(cookiePair(login.cookies[1])))!;
  accounts.unlink(req(undefined, {}, "DELETE"), "feishu");
  expect(accounts.sessionActive(session.key)).toBe(false);
  expect(accounts.publicStatus(req()).methods.find(method => method.provider === "feishu")?.state).toBe("unbound");
  expect(accounts.settings(req()).providers.find(app => app.provider === "feishu")?.clientId).toBe(app.clientId);
  const rebound = accounts.start(req(), "feishu", { bind: true }, true);
  expect((await finish(accounts, "feishu", rebound)).destination).toBe("/accounts?provider=feishu&accountResult=bound");
  accounts.configure(req(undefined, {}, "DELETE"), "feishu");
  expect(accounts.publicStatus(req()).methods.find(method => method.provider === "feishu")?.state).toBe("unconfigured");
});

test("requires a configured HTTPS origin for web applications", () => {
  expect(readPublicOrigin("https://workbench.example.test/")).toBe(origin);
  expect(() => readPublicOrigin("http://workbench.example.test")).toThrow();
  expect(() => readPublicOrigin(origin + "/path")).toThrow();
});

test("allows the demo account on an explicitly configured LAN proxy origin", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workbench-lan-accounts-"));
  const lanOrigin = "http://192.168.11.31:18887";
  expect(readMockLanOrigin(lanOrigin)).toBe(lanOrigin);
  const localOrigin = "http://127.0.0.1:18787";
  const accounts = createAccounts({ directory, origin: null, mockOrigin: localOrigin, mockLanOrigin: lanOrigin });
  cleanup.push(() => rmSync(directory, { recursive: true }), () => accounts.close());
  const proxied = (cookie?: string, headers = {}, method = "POST") => ({
    headers: { host: "192.168.11.31:18887", origin: lanOrigin, "x-forwarded-for": "10.0.2.2", cookie, ...headers },
    socket: { remoteAddress: "127.0.0.1" }, method,
  }) as unknown as IncomingMessage;
  const state = (request: IncomingMessage) => accounts.publicStatus(request).methods[0].state;
  expect(state(proxied())).toBe("ready");
  expect(state(proxied(undefined, { host: "127.0.0.1:18887" }))).toBe("unavailable");
  expect(state(proxied(undefined, { "x-forwarded-for": undefined }))).toBe("unavailable");
  expect(() => accounts.start(proxied(undefined, { origin: "http://another.test" }), "cloud", {}, false)).toThrow(AccountError);
  expect(() => accounts.start(proxied(), "cloud", { username: "demo", password: "incorrect" }, false)).toThrow(AccountError);
  const login = accounts.start(proxied(), "cloud", { username: "demo", password: "workbench-demo", returnTo: "/tasks" }, false);
  const callback = new URL(login.url);
  expect(callback.origin).toBe(lanOrigin);
  const complete = await accounts.complete(proxied(cookiePair(login.cookie), { origin: undefined }, "GET"), "cloud", callback.searchParams);
  expect(complete.destination).toBe("/tasks");
  const session = cookiePair(complete.cookies[1]);
  expect(accounts.session(proxied(session))?.provider).toBe("cloud");
  expect(accounts.session(proxied(session, { origin: "http://another.test" }))).toBeNull();
  accounts.logout(proxied(session));
  expect(accounts.session(proxied(session))).toBeNull();
  expect(readMockLanOrigin("http://10.1.2.3:18887")).toBe("http://10.1.2.3:18887");
  expect(() => readMockLanOrigin("http://example.test")).toThrow();
});

test("password logout stays revoked after reopening the local store until expiry", () => {
  const directory = mkdtempSync(join(tmpdir(), "workbench-password-revocation-"));
  let now = 500;
  const open = () => createAccounts({ directory, origin: null, mockOrigin: null, now: () => now });
  const accounts = open();
  cleanup.push(() => rmSync(directory, { recursive: true }));
  accounts.revokePassword("first", 1000);
  accounts.close();
  const restarted = open();
  cleanup.push(() => restarted.close());
  expect(restarted.passwordRevoked("first")).toBe(true);
  expect(restarted.passwordRevoked("other")).toBe(false);
  now = 1000;
  expect(restarted.passwordRevoked("first")).toBe(false);
});
