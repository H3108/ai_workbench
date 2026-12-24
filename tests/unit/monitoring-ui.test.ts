import { expect, test } from "bun:test";
import { formatCodexUserAgent } from "../../public/workbench/monitoring";

test("formats an incomplete Codex user agent without exposing the raw unknown marker", () => {
  expect(formatCodexUserAgent("ai-workbench/0.149.1 (Ubuntu 24.4.0; x86_64) unknown (ai-workbench; 0.2.0)"))
    .toBe("ai-workbench/0.149.1 (Ubuntu 24.4.0; x86_64) 版本未知 (ai-workbench; 0.2.0)");
  expect(formatCodexUserAgent("  UNKNOWN  ")).toBe("版本未知");
  expect(formatCodexUserAgent(undefined)).toBe("");
});
