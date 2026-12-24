// Only classify errors. Never send raw agent stderr, credentials or prompts to journald.
export function logFailure(component: string, error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const reason = typeof code === "string" && /^(E[A-Z0-9_]{2,25}|SQLITE_[A-Z_]+)$/.test(code) ? code : "FAILED";
  console.error(JSON.stringify({ level: "error", component, reason }));
}
export function restartDelay(failures: number) {
  return Math.min(30000, 1000 * 2 ** Math.min(failures, 5));
}
