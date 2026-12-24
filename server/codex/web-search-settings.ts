import { isWebSearchMode, type WebSearchSettings } from "../../shared/web-search";
import type { CodexRequest } from "./rpc";
import { isRecord } from "../../shared/contracts";

export function createWebSearchSettings(request: CodexRequest) {
  async function read(cwd: string): Promise<WebSearchSettings> {
    const response = await request("config/read", { cwd, includeLayers: true });
    const data = isRecord(response) ? response : {};
    const layers = Array.isArray(data.layers) ? data.layers.filter(isRecord) : [];
    const user = layers.find(layer => isRecord(layer.name) && layer.name.type === "user" && layer.name.profile == null);
    const userMode = isRecord(user?.config) ? user.config.web_search : undefined;
    const mode = isRecord(data.config) ? data.config.web_search : undefined;
    if (mode != null && !isWebSearchMode(mode)) throw new Error("Unsupported web search mode");
    return {
      mode: mode ?? null,
      userMode: isWebSearchMode(userMode) ? userMode : null,
      revision: typeof user?.version === "string" ? user.version : null,
    };
  }

  async function save(cwd: string, mode: unknown, revision: unknown) {
    if (mode !== null && !isWebSearchMode(mode)) throw new Error("Unsupported web search mode");
    const current = await read(cwd);
    if (!current.revision || revision !== current.revision)
      throw new Error("Codex configuration changed. Reload settings and try again.");
    await request("config/batchWrite", {
      expectedVersion: current.revision,
      edits: [{ keyPath: "web_search", value: mode, mergeStrategy: "replace" }],
      reloadUserConfig: true,
    });
    return read(cwd);
  }

  return { read, save };
}
