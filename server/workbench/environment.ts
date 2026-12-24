/** Existing installations can continue using the previous environment variable names. */
export function workbenchEnv(name: string, env: NodeJS.ProcessEnv = process.env) {
  return env[`AI_WORKBENCH_${name}`] ?? env[`CODEX_WEBUI_${name}`];
}
