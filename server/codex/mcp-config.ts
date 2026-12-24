import { isRecord, type Params } from "../../shared/contracts";
import type { CodexRequest } from "./rpc";
import { isDeepStrictEqual } from "node:util";

const serverName = /^[A-Za-z0-9_-]{1,64}$/;
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function createMcpConfig(request: CodexRequest) {
  async function read() {
    const response = await request("config/read", { includeLayers: true });
    const layers = isRecord(response) && Array.isArray(response.layers) ? response.layers.filter(isRecord) : [];
    const layer = layers.find(entry => isRecord(entry.name) && entry.name.type === "user" && entry.name.profile == null);
    if (!layer || typeof layer.version !== "string") throw new Error("Codex user configuration is unavailable");
    const servers = isRecord(layer.config) ? layer.config.mcp_servers : undefined;
    return { revision: layer.version as string, servers: isRecord(servers) ? servers : {} };
  }

  async function list(check?: unknown) {
    const { revision, servers } = await read();
    let matches: boolean | undefined;
    if (isRecord(check) && typeof check.name === "string" && serverName.test(check.name)) {
      const saved = Object.hasOwn(servers, check.name) ? servers[check.name] : undefined;
      if (check.operation === "remove") matches = saved === undefined;
      else if (check.operation === "save" && isRecord(saved)) {
        try {
          matches = isDeepStrictEqual(normalizeEntry(check, check.create === true ? {} : saved), saved);
        } catch {
          matches = false;
        }
      } else matches = false;
    }
    return {
      revision,
      ...(matches === undefined ? {} : { matches }),
      entries: Object.entries(servers).flatMap(([name, config]) => {
        if (!serverName.test(name) || !isRecord(config)) return [];
        const transport = typeof config.url === "string" ? "http" :
          typeof config.command === "string" ? "stdio" : null;
        return transport ? [{ name, transport, enabled: config.enabled !== false }] : [];
      }),
    };
  }

  async function update(method: string, params: Params) {
    const { name, revision } = params;
    if (typeof name !== "string" || !serverName.test(name)) throw new Error("Use letters, numbers, hyphens, or underscores for the server name");
    const current = await read();
    if (revision !== current.revision) throw new Error("MCP settings changed. Refresh the list and try again.");
    const old = Object.hasOwn(current.servers, name) ? current.servers[name] : undefined;
    let value: Params | null = null;
    if (method === "host/mcp/config/remove") {
      if (!isRecord(old)) throw new Error("MCP server not found in user configuration");
    } else {
      if (params.create === true && old !== undefined) throw new Error("An MCP server with this name already exists");
      if (params.create !== true && !isRecord(old)) throw new Error("MCP server not found in user configuration");
      value = normalizeEntry(params, isRecord(old) ? old : {});
    }
    const result = await request("config/batchWrite", {
      expectedVersion: current.revision,
      edits: [{ keyPath: `mcp_servers.${name}`, value, mergeStrategy: "replace" }],
      reloadUserConfig: true,
    });
    const reloaded = await request("config/mcpServer/reload", {}).then(() => true, () => false);
    return { reloaded, overridden: result.status === "okOverridden" };
  }

  return { list, update };
}

function normalizeEntry(params: Params, previous: Params): Params {
  const { transport, enabled, url, command, args, tokenEnvironment } = params;
  if (typeof enabled !== "boolean") throw new Error("Invalid MCP server state");
  const entry = { ...previous, enabled };
  if (transport === "http" && !Object.hasOwn(previous, "command")) {
    const address = url ?? previous.url;
    let parsed: URL;
    try {
      if (typeof address !== "string" || address.length > 4096) throw new Error();
      parsed = new URL(address);
      if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) throw new Error();
    } catch {
      throw new Error("Enter a valid HTTP or HTTPS MCP URL");
    }
    const result: Params = { ...entry, url: parsed.href };
    if (tokenEnvironment !== undefined) {
      if (tokenEnvironment === "") delete result.bearer_token_env_var;
      else if (typeof tokenEnvironment === "string" && envName.test(tokenEnvironment))
        result.bearer_token_env_var = tokenEnvironment;
      else throw new Error("Enter a valid server environment variable name");
    }
    return result;
  }
  if (transport === "stdio" && !Object.hasOwn(previous, "url")) {
    const executable = command ?? previous.command;
    if (typeof executable !== "string" || !executable.trim() || executable.length > 1024 || /[\0\r\n]/.test(executable))
      throw new Error("Enter the MCP executable on the server");
    const result: Params = { ...entry, command: executable.trim() };
    if (args !== undefined) {
      if (!Array.isArray(args) || args.length > 64 || args.some(value => typeof value !== "string" || value.includes("\0") || value.length > 4096))
        throw new Error("MCP arguments must be a JSON array of strings");
      result.args = args;
    }
    return result;
  }
  throw new Error("Invalid MCP transport");
}
