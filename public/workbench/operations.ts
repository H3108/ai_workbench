import type { TaskStatus } from '../../shared/task-lifecycle';
export const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const modelStatuses = {
  disconnected: ['服务未就绪', 'bad'],
  'needs-account': ['未配置', ''],
  unchecked: ['待验证', ''],
  checking: ['验证中', 'warn'],
  ready: ['验证通过', 'good'],
  timeout: ['验证超时', 'warn'],
  failed: ['验证失败', 'bad'],
};
const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
type Api = <T>(path: string, options?: RequestInit) => Promise<T>;
export type PageFactory = (
  root: HTMLElement,
  api: Api,
  refresh: () => void,
  act: (task: () => Promise<void>) => Promise<void>,
) => () => Promise<void>;
let current: PageFactory | undefined;
let currentRoute = '';
let stop = () => {};
export function activatePage(factory: PageFactory | undefined, root: HTMLElement, api: Api, route = '') {
  if (current === factory && currentRoute === route) return;
  current = factory;
  currentRoute = route;
  stop();
  if (!factory) return;
  let active = true,
    pending = false,
    again = false,
    changing = false;
  let timer: number;
  const reads = new AbortController();
  const alert = root.querySelector<HTMLElement>('.op-error')!;
  const readStatus = root.querySelector<HTMLElement>('[data-read-status]');
  const retry = root.querySelector<HTMLButtonElement>('[data-op-refresh]');
  let lastSuccess: number | null = null;
  const error = (reason: unknown) => {
    alert.hidden = !reason;
    alert.textContent = reason instanceof Error ? reason.message : '';
  };
  let readFailed = false;
  let lastReadSignature = '';
  let unchangedReads = 0;
  error(null);
  async function refresh() {
    clearTimeout(timer);
    if (!active || document.hidden) return;
    if (pending || changing) {
      again = true;
      return;
    }
    pending = true;
    if (retry) retry.disabled = true;
    if (readStatus && !lastSuccess) readStatus.textContent = '正在读取数据…';
    try {
      await load();
      if (active) {
        if (readFailed) error(null);
        lastSuccess = Date.now();
        if (readStatus) {
          if (!readStatus.hasAttribute('data-updated')) readStatus.textContent = '更新于 ' + time(lastSuccess);
          readStatus.dataset.tone = '';
        }
      }
      readFailed = false;
    } catch (e) {
      readFailed = true;
      if (active) {
        error(e);
        for (const loading of root.querySelectorAll<HTMLElement>('[data-op-loading]')) loading.hidden = true;
        if (readStatus) {
          readStatus.textContent = lastSuccess
            ? '数据更新失败 · 上次成功读取 ' + time(lastSuccess)
            : '暂时无法读取数据，请重试。';
          readStatus.dataset.tone = 'warn';
        }
      }
    } finally {
      pending = false;
      if (active && retry) retry.disabled = false;
      if (active && !document.hidden) timer = window.setTimeout(refresh, again ? 0 : readFailed ? 5000 : Math.min(20000, 5000 * 2 ** unchangedReads));
      again = false;
    }
  }
  async function act(task: () => Promise<void>) {
    if (changing) return;
    changing = true;
    unchangedReads = 0;
    readFailed = false;
    error(null);
    try {
      await task();
    } catch (e) {
      if (active) error(e);
    } finally {
      changing = false;
      void refresh();
    }
  }
  const load = factory(
    root,
    async <T>(path: string, options?: RequestInit) => {
      const timeout = AbortSignal.timeout(40000);
      // Stop obsolete reads when navigating away. An accepted mutation must run to completion.
      const reading = !options?.method || options.method === 'GET';
      const signal = reading ? AbortSignal.any([reads.signal, timeout]) : timeout;
      const result = await api<T>(path, { signal, ...options });
      if (reading && !active) throw new Error('页面已切换。');
      if (reading) {
        const signature = path + JSON.stringify(result);
        unchangedReads = signature === lastReadSignature ? Math.min(unchangedReads + 1, 2) : 0;
        lastReadSignature = signature;
      }
      return result;
    },
    refresh,
    act,
  );
  document.addEventListener('visibilitychange', refresh);
  if (retry) {
    retry.disabled = false;
    retry.onclick = () => void refresh();
  }
  stop = () => {
    active = false;
    reads.abort();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', refresh);
  };
  void refresh();
}
export const labels: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '运行中',
  cancelling: '取消中',
  approval: '待审批或输入',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
};
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', style = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = style;
  return node;
}
export function link(label: string, url: string) {
  const a = el('a', label, 'op-link');
  a.href = url;
  return a;
}
export function statusTag(label: string, status: string) {
  const badge = el('span', label, 'tag');
  if (status === 'completed') badge.dataset.tone = 'good';
  if (status === 'failed' || status === 'interrupted') badge.dataset.tone = 'bad';
  if (status === 'approval' || status === 'unconfirmed') badge.dataset.tone = 'warn';
  return badge;
}
export function button(label: string, onClick: () => void) {
  const b = el('button', label, 'outline');
  b.type = 'button';
  b.onclick = onClick;
  return b;
}
export function time(at: number | null) {
  return at !== null && Number.isFinite(at) ? dateFormatter.format(at) : '暂无记录';
}
