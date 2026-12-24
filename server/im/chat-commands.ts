import { resolveLocalFile } from "../workspace/file-service";
import type { ImStore } from "./store";
import type { createImProjectScope, StandaloneProjects } from "./project-scope";
import type { Bot, Incoming, ImLink } from "./types";

type Reply = (text: string, link?: ImLink) => void;

export function createChatCommands({
  store, scope, standalone, publicOrigin,
}: {
  store: ImStore;
  scope: ReturnType<typeof createImProjectScope>;
  standalone?: StandaloneProjects;
  publicOrigin: string | null;
}) {
  const { selectedProject, projectPaths, runnerAt } = scope;
  return function handleChatCommand(bot: Bot, incoming: Incoming, reply: Reply): boolean {
    if (/^(帮助|\/help)$/.test(incoming.text)) {
      reply("直接发送任务描述可创建新对话。\n继续 #对话编号 新指令：在原对话中继续，编号保持不变。也可写“继续 #对话编号.轮次”。\n查看 #对话编号.轮次：查询某一轮任务。\n取消 #对话编号.轮次：停止某一轮任务。\n项目：查看可用项目。\n切换项目 项目路径：设置当前聊天的任务目录。\n获取文件 项目内路径：获取下载链接。\n订阅通知 / 取消订阅：定时任务及服务状态通知。");
      return true;
    }
    if (incoming.text === "订阅通知" || incoming.text === "取消订阅") {
      const enabled = incoming.text === "订阅通知";
      store.subscribe(bot, incoming, enabled);
      reply(enabled ? "已订阅当前项目的自动化任务结果及 Codex 服务状态通知。" : "已取消主动通知订阅。");
      return true;
    }
    if (incoming.text === "项目") {
      const selected = selectedProject(bot, incoming);
      reply(`当前项目：${selected || "无项目"}\n可用项目：\n${scope.projects.map(item => `${item.name} · ${item.cwd}`).join("\n") || "暂无已登记项目"}\n发送“切换项目 项目路径”进行切换。${standalone ? "发送“切换项目 无项目”开始独立对话。" : ""}`);
      return true;
    }
    const switchProject = /^切换项目(?:\s+([\s\S]+))?$/.exec(incoming.text);
    if (switchProject) {
      const cwd = switchProject[1]?.trim();
      if (standalone && cwd === "无项目") {
        store.setChatProject(bot, incoming, "");
        reply("当前聊天已切换为无项目。新任务将在独立目录执行。");
        return true;
      }
      if (!cwd || !projectPaths().includes(cwd)) { reply("请发送“项目”，并选择一个可用项目的完整路径。"); return true; }
      store.setChatProject(bot, incoming, cwd);
      reply(`当前聊天项目已切换为 ${cwd}。新任务将在该项目执行。`);
      return true;
    }
    const download = /^获取文件(?:\s+([\s\S]+))?$/.exec(incoming.text);
    if (download) {
      const cwd = selectedProject(bot, incoming);
      if (!publicOrigin || !download[1] || !projectPaths().includes(cwd)) {
        reply("请设置手机可访问的工作台地址，选择项目后发送“获取文件 项目内文件路径”。");
        return true;
      }
      try {
        const file = resolveLocalFile(download[1], { cwd, allowedRoots: [cwd] });
        if (!runnerAt(cwd).ready()) throw new Error("Project unavailable");
        const url = new URL("/api/files/download", publicOrigin);
        url.searchParams.set("cwd", cwd);
        url.searchParams.set("path", file.path);
        reply(`${file.filename}\n下载文件：${url}`, url.protocol === "https:" ? { label: "下载文件", url: url.href } : undefined);
      } catch { reply("找不到项目内的文件，请检查路径。"); }
      return true;
    }
    return false;
  };
}
