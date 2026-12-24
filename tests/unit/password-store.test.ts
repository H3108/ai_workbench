import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStoredPassword } from "../../server/auth/server-security.ts";
import { loadStoredPassword, passwordStorePath, saveStoredPassword } from "../../server/auth/password-store.ts";
import { workbenchEnv } from "../../server/workbench/environment";

describe("managed LAN password store", () => {
  test("resolves the configured location", () => {
    expect(passwordStorePath({ CODEX_WEBUI_AUTH_STORE: "./custom-auth.json" })).toBe(join(process.cwd(), "custom-auth.json"));
    expect(passwordStorePath({ AI_WORKBENCH_AUTH_STORE: "./current-auth.json", CODEX_WEBUI_AUTH_STORE: "./custom-auth.json" }))
      .toBe(join(process.cwd(), "current-auth.json"));
    const codexHome = join(tmpdir(), "codex-home");
    expect(passwordStorePath({ CODEX_HOME: codexHome })).toBe(join(codexHome, "codex-webui-auth.json"));
  });

  test("current environment settings take precedence and existing deployments remain compatible", () => {
    expect(workbenchEnv("PASSWORD", { CODEX_WEBUI_PASSWORD: "previous" })).toBe("previous");
    expect(workbenchEnv("PASSWORD", { AI_WORKBENCH_PASSWORD: "current", CODEX_WEBUI_PASSWORD: "previous" })).toBe("current");
    expect(workbenchEnv("PASSWORD", { AI_WORKBENCH_PASSWORD: "", CODEX_WEBUI_PASSWORD: "previous" })).toBe("");
  });

  test("writes only the credential hash with private permissions and never overwrites", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-webui-password-store-"));
    const path = join(root, "nested", "auth.json");
    const password = "correct horse battery staple";
    const credential = createStoredPassword(password, { salt: "0123456789abcdef" });
    try {
      saveStoredPassword(path, credential);
      const raw = readFileSync(path, "utf8");
      expect(raw).not.toContain(password);
      expect(loadStoredPassword(path)).toEqual(credential);
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(() => saveStoredPassword(path, credential)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects malformed credential files", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-webui-password-store-invalid-"));
    const path = join(root, "auth.json");
    try {
      writeFileSync(path, '{"version":1,"algorithm":"scrypt"}\n');
      expect(() => loadStoredPassword(path)).toThrow("Invalid AI Workbench password store");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
