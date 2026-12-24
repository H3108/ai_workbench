type Attempt = {
  failures: number;
  windowStarted: number;
  blockedUntil: number;
  touchedAt: number;
};

export type LoginRateLimit = {
  check(key: string, now?: number): { allowed: boolean; retryAfterMs: number };
  failure(key: string, now?: number): void;
  success(key: string): void;
};

const windowMs = 60_000;
const blockMs = 30_000;
const maxFailures = 5;
const maxEntries = 10_000;

export function createLoginRateLimit(): LoginRateLimit {
  const attempts = new Map<string, Attempt>();

  function prune(now: number) {
    if (attempts.size <= maxEntries) return;
    for (const [key, entry] of attempts) {
      if (now - entry.touchedAt > windowMs * 10) attempts.delete(key);
      if (attempts.size <= maxEntries) break;
    }
    while (attempts.size > maxEntries) {
      let oldestKey: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, entry] of attempts) {
        if (entry.touchedAt < oldestAt) {
          oldestKey = key;
          oldestAt = entry.touchedAt;
        }
      }
      if (!oldestKey) break;
      attempts.delete(oldestKey);
    }
  }

  function entryFor(key: string, now: number) {
    const existing = attempts.get(key);
    if (existing && now - existing.windowStarted < windowMs) {
      existing.touchedAt = now;
      return existing;
    }
    const entry: Attempt = { failures: 0, windowStarted: now, blockedUntil: 0, touchedAt: now };
    attempts.set(key, entry);
    prune(now);
    return entry;
  }

  return {
    check(key, now = Date.now()) {
      const entry = attempts.get(key);
      if (!entry || now - entry.windowStarted >= windowMs) return { allowed: true, retryAfterMs: 0 };
      entry.touchedAt = now;
      const retryAfterMs = Math.max(0, entry.blockedUntil - now);
      return { allowed: retryAfterMs === 0, retryAfterMs };
    },
    failure(key, now = Date.now()) {
      const entry = entryFor(key, now);
      entry.failures++;
      if (entry.failures >= maxFailures) entry.blockedUntil = now + blockMs;
    },
    success(key) {
      attempts.delete(key);
    },
  };
}
