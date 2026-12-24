import type { WorkbenchStatus } from '../../shared/operations';
import { root, view } from './workbench-view.js';
import { copyText } from './clipboard.js';

const desktopDialog = root.querySelector<HTMLDialogElement>('dialog[aria-labelledby="dev-desktop-title"]')!;
const clients = {
  codex: {
    name: 'Codex',
    icon: '›_',
    step: '在 ChatGPT 桌面版中打开「设置 → 连接」，添加 SSH 主机。',
    guide: 'https://developers.openai.com/codex/remote-connections/',
  },
  claude: {
    name: 'Claude Code',
    icon: '✳',
    step: '在 Claude Desktop 的「Code」中打开「Other machines → Add SSH connection」。',
    guide: 'https://code.claude.com/docs/en/desktop-ssh',
  },
};
const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function openDesktop(name: string, connection: WorkbenchStatus['desktop'] | undefined) {
  const client = clients[name as keyof typeof clients];
  view('desktop-title').textContent = `连接 ${client.name} 桌面版`;
  view('desktop-icon').textContent = client.icon;
  view('desktop-icon').classList.toggle('claude', name === 'claude');
  view('desktop-step').textContent = client.step;
  view('desktop-guide').href = client.guide;
  view('copy-status').textContent = '';
  const localOnly = connection && loopbackHosts.has(connection.target.split('@').at(-1)!.toLowerCase());
  const remoteBrowser = !loopbackHosts.has(location.hostname.toLowerCase());
  const usable = Boolean(connection && !(localOnly && remoteBrowser));
  view('desktop-unavailable').hidden = usable;
  view('desktop-unavailable').textContent = connection && localOnly && remoteBrowser
    ? `此实例的 SSH 入口仅在宿主机可用（${connection.target}，端口 ${connection.port}）。请在宿主机打开桌面客户端，或请管理员配置可访问的 SSH 主机。`
    : '尚未配置 SSH 主机。请联系工作台管理员。';
  view('desktop-fields').hidden = !usable;
  view('desktop-project-field').hidden = !usable || !connection?.project;
  view('desktop-steps').hidden = !usable;
  for (const [field, key] of [
    ['host', 'target'],
    ['port', 'port'],
    ['project', 'project'],
  ] as const) {
    (document.getElementById(`dev-desktop-${field}`) as HTMLInputElement).value = String(connection?.[key] ?? '');
  }
  desktopDialog.showModal();
}

export function closeDesktop() {
  desktopDialog.close();
}

export async function copyDesktopField(id: string) {
  const field = document.getElementById(id) as HTMLInputElement;
  try {
    await copyText(field.value);
    view('copy-status').textContent = '已复制';
  } catch {
    field.focus();
    field.select();
    view('copy-status').textContent = '请按 Ctrl+C 或 ⌘C 复制选中的内容。';
  }
}
