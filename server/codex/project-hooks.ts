import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, isAbsolute, sep } from "node:path";
import { isRecord } from "../../shared/contracts";
import type { CodexRequest } from "./rpc";

const maxConfigSize = 256 * 1024;
const pendingWrites = new Set<string>();
const records = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
const textValue = (value: unknown) => typeof value === "string" ? value : undefined;
const messages = (value: unknown) => Array.isArray(value) ? value.map(item =>
  typeof item === "string" ? item : isRecord(item) && typeof item.message === "string" ? item.message : null,
).filter((item): item is string => item !== null) : [];

async function stat(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

export async function readProjectHooks(cwd: string) {
  const directory = join(cwd, ".codex");
  const folder = await stat(directory);
  if (folder && !folder.isDirectory()) throw new Error("The project .codex folder must be a regular directory");
  const path = join(directory, "hooks.json");
  const file = await stat(path);
  if (file && (!file.isFile() || file.size > maxConfigSize))
    throw new Error("The project hooks file must be a regular file under 256 KB");
  const text = file ? await readFile(path, "utf8") : '{\n  "hooks": {}\n}\n';
  const revision = file ? createHash("sha256").update(text).digest("hex") : null;
  return { text, revision };
}

export async function saveProjectHooks(cwd: string, text: unknown, revision: unknown) {
  if (typeof text !== "string" || Buffer.byteLength(text) > maxConfigSize)
    throw new Error("The project hooks file must be a regular file under 256 KB");
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new Error("Enter valid Hooks JSON"); }
  if (!isRecord(parsed) || !isRecord(parsed.hooks)) throw new Error("The Hooks JSON needs a hooks object");
  for (const groups of Object.values(parsed.hooks)) {
    if (!Array.isArray(groups) || !groups.every(group => isRecord(group) && Array.isArray(group.hooks)))
      throw new Error("Each hook event needs an array of hook groups");
  }
  if (pendingWrites.has(cwd)) throw new Error("Another tab is saving the project hooks");
  pendingWrites.add(cwd);
  const directory = join(cwd, ".codex");
  const temporary = join(directory, `hooks.${randomUUID()}.json.tmp`);
  try {
    const current = await readProjectHooks(cwd);
    if (current.revision !== revision) throw new Error("The project hooks changed. Reopen the editor and try again.");
    await mkdir(directory, { recursive: true });
    await writeFile(temporary, text.endsWith("\n") ? text : text + "\n", { mode: 0o600, flag: "wx" });
    try {
      const latest = await readProjectHooks(cwd);
      if (latest.revision !== revision) throw new Error("The project hooks changed. Reopen the editor and try again.");
      await rename(temporary, join(directory, "hooks.json"));
    } finally {
      await rm(temporary, { force: true });
    }
  } finally {
    pendingWrites.delete(cwd);
  }
  return { ok: true };
}

export function createHookSettings(request: CodexRequest) {
  async function config(cwd: string) {
    const result = await request<import("../../shared/contracts").Params>("config/read", { cwd, includeLayers: true });
    const user = records(result.layers).find(layer => isRecord(layer.name) && layer.name.type === "user" && layer.name.profile == null);
    const projects = Object.entries(isRecord(result.config) && isRecord(result.config.projects) ? result.config.projects : {})
      .filter(([path]) => {
        const child = relative(path, cwd);
        return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
      })
      .sort(([a], [b]) => b.length - a.length);
    return { revision: user?.version, projectTrusted: isRecord(projects[0]?.[1]) && projects[0][1].trust_level === "trusted" };
  }

  async function list(cwd: string, project: boolean) {
    const [hooksResponse, settings, file] = await Promise.all([
      request<import("../../shared/contracts").Params>("hooks/list", { cwds: [cwd] }),
      project ? config(cwd) : null,
      project ? readProjectHooks(cwd) : null,
    ]);
    const data = records(hooksResponse.data);
    return {
      hooks: data.flatMap(entry => records(entry.hooks)).map(hook => ({
        key: textValue(hook.key) || "", event: textValue(hook.eventName), source: textValue(hook.source), sourcePath: textValue(hook.sourcePath),
        enabled: hook.enabled, trustStatus: textValue(hook.trustStatus), currentHash: textValue(hook.currentHash),
        description: textValue(hook.command) || (textValue(hook.server) && textValue(hook.tool) ? `${textValue(hook.server)}/${textValue(hook.tool)}` : textValue(hook.handlerType)),
        canTrust: hook.isManaged !== true && ["project", "user"].includes(textValue(hook.source) || "") &&
          ["untrusted", "modified"].includes(textValue(hook.trustStatus) || ""),
      })),
      errors: data.flatMap(entry => [
        ...messages(entry.errors),
        ...messages(entry.warnings),
      ]),
      hasErrors: data.some(entry => (Array.isArray(entry.errors) && entry.errors.length > 0) || (Array.isArray(entry.warnings) && entry.warnings.length > 0)),
      projectTrusted: settings?.projectTrusted,
      projectConfigured: file?.revision != null,
    };
  }

  async function update(cwd: string, input: Record<string, unknown>) {
    const settings = await config(cwd);
    if (typeof settings.revision !== "string") throw new Error("Codex configuration is unavailable");
    let edit;
    if (input.action === "trustProject") {
      edit = { keyPath: "projects", value: { [cwd]: { trust_level: "trusted" } }, mergeStrategy: "upsert" };
    } else if (input.action === "trustHook") {
      const { hooks } = await list(cwd, true);
      const hook = hooks.find(item => item.key === input.key && item.currentHash === input.currentHash && item.canTrust);
      if (!hook) throw new Error("The hook changed. Refresh and review it again.");
      edit = { keyPath: "hooks.state", value: { [hook.key]: { trusted_hash: hook.currentHash } }, mergeStrategy: "upsert" };
    } else throw new Error("Invalid hook action");
    await request("config/batchWrite", { expectedVersion: settings.revision, edits: [edit], reloadUserConfig: true });
    const updated = await list(cwd, true);
    const applied = input.action === "trustProject" ? updated.projectTrusted :
      updated.hooks.some(hook => hook.key === input.key && hook.currentHash === input.currentHash &&
        hook.trustStatus === "trusted");
    if (!applied) throw new Error("Codex could not apply the requested trust setting");
    return updated;
  }
  return { list, update };
}
