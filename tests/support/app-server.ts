import type { Subprocess } from "bun";

/** Wait for a newly spawned test instance. Model authorization is checked separately. */
export async function waitForAppServer(server: Pick<Subprocess, "exitCode">, origin: string, authorization?: string) {
  const started = performance.now();
  const deadline = started + 60_000;
  let listening = false;
  while (performance.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`Test server exited before readiness (code ${server.exitCode})`);
    const response = await fetch(new URL("/api/health", origin), {
      headers: authorization ? { authorization } : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    }).catch(() => null);
    if (response) {
      if (!response.ok) throw new Error(`Health endpoint returned HTTP ${response.status}`);
      listening = true;
      const body = await response.json() as { codex?: boolean };
      if (body.codex === true) {
        console.log(`HTTP and Codex ready in ${Math.round(performance.now() - started)}ms`);
        return;
      }
    }
    await Bun.sleep(250);
  }
  throw new Error(listening ? "Codex did not initialize within 60s" : "HTTP listener did not start within 60s");
}
