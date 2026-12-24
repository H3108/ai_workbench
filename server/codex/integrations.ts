import { isRecord, type Params } from "../../shared/contracts";

type Request = (method: string, params: Params) => Promise<unknown>;

const records = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
const text = (value: unknown) => typeof value === "string" ? value : undefined;

export function createIntegrations(request: Request, readWorkspaceThread: (id: unknown) => Promise<unknown>) {
  async function listWorkspaceSkills(cwd: string, forceReload = false) {
    const result = await request("skills/list", {cwds: [cwd], forceReload});
    const data = records(isRecord(result) ? result.data : undefined);
    return {
      skills: data.flatMap(entry => records(entry.skills)).map(skill => ({
        name: skill.name,
        path: skill.path,
        enabled: skill.enabled,
        scope: skill.scope,
        title: (isRecord(skill.interface) ? skill.interface.displayName : undefined) || skill.name,
        description: (isRecord(skill.interface) ? skill.interface.shortDescription : undefined) || skill.shortDescription || skill.description,
      })),
      hasErrors: data.some(entry => Array.isArray(entry.errors) && entry.errors.length > 0),
    };
  }

  async function listWorkspacePlugins(cwd: string, forceRefetch = false, installedOnly = false) {
    const catalogResult = installedOnly
      ? await request("plugin/installed", {cwds: [cwd]}).catch(error => {
          if (!isRecord(error) || (error.code !== -32601 && !/method not found|unknown method|unsupported method/i.test(text(error.message) || ""))) throw error;
          return pluginCatalog(cwd);
        })
      : await pluginCatalog(cwd, forceRefetch);
    const catalog = isRecord(catalogResult) ? catalogResult : {};
    const marketplaces = records(catalog.marketplaces);
    const marketplaceLoadErrors = Array.isArray(catalog.marketplaceLoadErrors) ? catalog.marketplaceLoadErrors : [];
    return {
      plugins: marketplaces.flatMap(marketplace => records(marketplace.plugins)
        .filter(plugin => !installedOnly || plugin.installed === true)
        .map(plugin => ({
          id: plugin.id,
          name: plugin.name,
          title: (isRecord(plugin.interface) ? plugin.interface.displayName : undefined) || plugin.name,
          description: isRecord(plugin.interface) ? plugin.interface.shortDescription : undefined,
          marketplace: (isRecord(marketplace.interface) ? marketplace.interface.displayName : undefined) || marketplace.name,
          installed: plugin.installed,
          enabled: plugin.enabled,
          availability: plugin.availability,
          catalog: marketplace.name,
          canInstall: canInstallPlugin(plugin),
        }))),
      hasErrors: marketplaceLoadErrors.length > 0,
      catalogAvailable: marketplaces.length > 0,
    };
  }

  async function pluginCatalog(cwd: string, forceRefetch = false) {
    return request("plugin/list", {cwds: [cwd], forceRefetch});
  }

  function canInstallPlugin(plugin: Params) {
    return !plugin.installed && plugin.installPolicy !== "NOT_AVAILABLE" &&
      plugin.availability !== "DISABLED_BY_ADMIN" && !plugin.mustShowInstallationInterstitial;
  }

  async function updatePlugin(method: string, params: Record<string, unknown>, cwd: string) {
    const {pluginId, catalog} = params;
    if (typeof pluginId !== "string" || typeof catalog !== "string") throw new Error("Invalid plugin settings");
    const catalogResult = await pluginCatalog(cwd);
    const marketplaces = records(isRecord(catalogResult) ? catalogResult.marketplaces : undefined);
    const match = marketplaces
      .filter(marketplace => marketplace.name === catalog)
      .flatMap(marketplace => records(marketplace.plugins)
        .filter(plugin => plugin.id === pluginId)
        .map(plugin => ({plugin, marketplace})));
    if (match.length !== 1) throw new Error("Plugin is unavailable in the current catalog");
    const {plugin, marketplace} = match[0];
    if (method === "plugin/uninstall") {
      if (!plugin.installed) throw new Error("Plugin is unavailable in the current catalog");
      return request("plugin/uninstall", {pluginId: plugin.id});
    }
    if (!canInstallPlugin(plugin)) throw new Error("Plugin is unavailable in the current catalog");
    const source = marketplace.path ? {marketplacePath: marketplace.path} : {remoteMarketplaceName: marketplace.name};
    const installed = await request("plugin/install", {pluginName: plugin.name, ...source});
    const result = isRecord(installed) ? installed : {};
    return {requiresAuthorization: Boolean((Array.isArray(result.appsNeedingAuth) && result.appsNeedingAuth.length) || result.authPolicy === "ON_INSTALL")};
  }

  async function listMcpStatus(params: Record<string, unknown>) {
    if (params.threadId != null) await readWorkspaceThread(params.threadId);
    const response = await request("mcpServerStatus/list", {
      threadId: params.threadId,
      cursor: typeof params.cursor === "string" ? params.cursor : undefined,
      detail: "toolsAndAuthOnly",
      limit: 50,
    });
    const result = isRecord(response) ? response : {};
    return {
      servers: records(result.data).map(server => ({
        name: server.name,
        environmentId: server.environmentId,
        authStatus: server.authStatus,
        runtimeStatus: server.runtimeStatus,
        toolCount: Object.keys(server.tools || {}).length,
        toolListFailed: Boolean(server.toolsError),
      })),
      nextCursor: result.nextCursor,
    };
  }

  async function loginMcpServer(params: Record<string, unknown>) {
    if (typeof params.name !== "string" || !params.name || params.name.length > 256) throw new Error("Invalid MCP server");
    if (params.threadId != null) await readWorkspaceThread(params.threadId);
    const response = await request("mcpServer/oauth/login", {
      name: params.name,
      environmentId: typeof params.environmentId === "string" ? params.environmentId : undefined,
      threadId: params.threadId,
    });
    const result = isRecord(response) ? response : {};
    if (typeof result.authorizationUrl !== "string") throw new Error("Invalid MCP authorization URL");
    const url = new URL(result.authorizationUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Invalid MCP authorization URL");
    }
    return {authorizationUrl: url.href};
  }

  async function setSkillEnabled(params: Record<string, unknown>, cwd: string) {
    if (typeof params.enabled !== "boolean" || typeof params.path !== "string") throw new Error("Invalid skill settings");
    const { skills } = await listWorkspaceSkills(cwd);
    const skill = skills.find(entry => entry.path === params.path);
    if (!skill) throw new Error("The selected skill is unavailable. Refresh the skills list and select it again");
    return request("skills/config/write", {path: skill.path, enabled: params.enabled});
  }

  return { listWorkspaceSkills, listWorkspacePlugins, listMcpStatus, loginMcpServer, setSkillEnabled, updatePlugin };
}
