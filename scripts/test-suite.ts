import { resolve } from "node:path";

// Keep the original execution order. Some scenarios share a running test instance.
const suites = {
  browser: [
    "browser-smoke.mjs",
    "browser-panel.e2e.mjs",
    "browser-site-compat.e2e.mjs",
    "ws-sse-fallback.e2e.mjs",
    "chrome-layout.e2e.mjs",
    "conversation-native.e2e.mjs",
    "activity-state.e2e.mjs",
    "sidebar-projects.e2e.mjs",
    "runtime-activity.e2e.mjs",
    "composer-submit-state.e2e.mjs",
    "composer-queue.e2e.mjs",
    "task-notifications.e2e.mjs",
    "goal-mcp.e2e.mjs",
    "audit-regressions.e2e.mjs",
    "feishu-task.e2e.mjs",
    "operations.e2e.mjs",
    "wan-performance.e2e.mjs",
    "schedule-restart.e2e.mjs",
    "custom-model-selection.e2e.mjs",
    "file-download.e2e.mjs",
    "image-viewer.e2e.mjs",
    "composer-native.e2e.mjs",
    "composer-autocomplete.e2e.mjs",
    "project-modes.e2e.mjs",
    "terminal-native.e2e.mjs",
    "side-utilities.e2e.mjs",
    "desktop-shell.e2e.mjs",
    "review-turn-selection.e2e.mjs",
    "theme-colors.e2e.mjs",
    "responsive-panels.e2e.mjs",
    "summary-scroll.e2e.mjs",
    "mobile-device-mode.e2e.mjs",
    "surfaces-browser.mjs",
    "i18n.e2e.mjs",
    "password-login.e2e.mjs",
    "password-setup.e2e.mjs",
    "workbench-ui.e2e.mjs",
  ],
  e2e: [
    "malformed-url.e2e.mjs",
    "account-api.e2e.mjs",
    "approval-e2e.mjs",
    "review-api-e2e.mjs",
    "dev-watch.e2e.mjs",
  ],
};

const name = Bun.argv[2];
if (name !== "browser" && name !== "e2e") throw new Error("Expected browser or e2e");
if (!process.env.AI_WORKBENCH_TEST_URL && !process.env.CODEX_WEBUI_TEST_URL) {
  throw new Error("请设置 AI_WORKBENCH_TEST_URL 指向独立测试实例，或运行 bun run test:desktop 自动创建临时实例。");
}
for (const file of suites[name]) {
  console.log(`\nRunning ${file}`);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../tests/e2e", file)], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0) process.exit(code);
}
