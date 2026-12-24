import { expect, test } from "bun:test";
import { createLoginRateLimit } from "../../server/auth/login-rate-limit";

test("login rate limit allows normal attempts and blocks repeated failures", () => {
  const limiter = createLoginRateLimit();
  const now = 1_700_000_000_000;
  expect(limiter.check("client", now).allowed).toBe(true);
  for (let index = 0; index < 5; index++) limiter.failure("client", now + index);
  const blocked = limiter.check("client", now + 5);
  expect(blocked.allowed).toBe(false);
  expect(blocked.retryAfterMs).toBeGreaterThan(0);
  expect(limiter.check("other-client", now + 5).allowed).toBe(true);
});

test("login rate limit resets after the window and clears on success", () => {
  const limiter = createLoginRateLimit();
  const now = 1_700_000_000_000;
  for (let index = 0; index < 5; index++) limiter.failure("client", now + index);
  expect(limiter.check("client", now + 60_001).allowed).toBe(true);
  limiter.failure("client", now + 60_002);
  limiter.success("client");
  expect(limiter.check("client", now + 60_003).allowed).toBe(true);
});
