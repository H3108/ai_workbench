import { el, time, modelStatuses, type PageFactory } from './operations.js';
import type { Monitoring, MetricPoint } from '../../shared/operations';

const botStatuses = {
  unconfigured: ['未配置', ''],
  paused: ['已暂停', 'warn'],
  connecting: ['连接中', 'warn'],
  online: ['已连接', 'good'],
  waiting: ['等待重连', 'warn'],
};

function setServiceState(node: HTMLElement, [text, tone]: string[]) {
  node.textContent = text;
  node.dataset.tone = tone;
}

function size(bytes: number) {
  if (bytes >= 2 ** 30) return (bytes / 2 ** 30).toFixed(1) + ' GiB';
  if (bytes >= 2 ** 20) return (bytes / 2 ** 20).toFixed(1) + ' MiB';
  if (bytes >= 2 ** 10) return (bytes / 2 ** 10).toFixed(1) + ' KiB';
  return bytes + ' B';
}
function percent(free: number, total: number) {
  return total ? ((1 - free / total) * 100).toFixed(1) + '%' : '无法读取';
}

/** Keep an incomplete upstream user-agent readable in the service summary. */
export function formatCodexUserAgent(value: string | null | undefined) {
  const userAgent = value?.trim() ?? '';
  return userAgent ? userAgent.replace(/\bunknown\b/gi, '版本未知') : '';
}

function chart(
  title: string,
  key: Exclude<keyof MetricPoint, 'at'>,
  value: string,
  info: string,
  data: Monitoring,
  hours: number,
  selected: Map<string, number>,
) {
  const panel = el('section', '', 'panel metric-panel');
  panel.append(el('h2', title), el('strong', value, 'op-number'), el('p', info, 'muted small'));
  const series = data.series.filter((p) => Number.isFinite(p[key]));
  const cap = key === 'tasks' ? Math.max(1, ...series.map((p) => p.tasks)) : 100;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 400 76');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', title + '趋势');
  const range = hours * 3600000;
  const axis = el('p', '', 'small muted trend-caption');
  const fmt = (v: number) => v + (key === 'tasks' ? ' 个' : '%');
  const caption = series.length ? '区间峰值 ' + fmt(Math.max(...series.map((p) => p[key]!))) : '暂无趋势数据';
  axis.textContent = caption;
  const path = document.createElementNS(ns, 'path');
  let last = 0;
  let line = '';
  for (const p of series) {
    const x = 397 - ((data.at - p.at) * 394) / range,
      y = 72 - (p[key]! * 68) / cap;
    const gap = p.at - last > (hours === 1 ? 120000 : hours === 24 ? 1200000 : 7200000);
    line += (gap ? 'M' : 'L') + x.toFixed(2) + ' ' + y.toFixed(2) + (gap ? 'h0.1' : '');
    last = p.at;
  }
  path.setAttribute('d', line);
  svg.append(path);
  panel.append(svg, axis);
  if (!series.length) return panel;
  const slider = el('input', '', 'trend-slider');
  slider.type = 'range';
  slider.min = '0';
  slider.max = String(series.length - 1);
  slider.step = '1';
  slider.dataset.trendKey = key;
  slider.setAttribute('aria-label', title + '采样时间');
  const marker = document.createElementNS(ns, 'line');
  marker.setAttribute('y1', '0');
  marker.setAttribute('y2', '76');
  marker.setAttribute('class', 'trend-marker');
  marker.style.display = 'none';
  svg.append(marker);
  function nearest(at: number) {
    return series.reduce((best, point, index) => Math.abs(point.at - at) < Math.abs(series[best].at - at) ? index : best, 0);
  }
  function show(index: number, commit = false) {
    const point = series[index];
    if (commit) selected.set(key, point.at);
    slider.value = String(index);
    const label = time(point.at) + ' · ' + fmt(point[key]!);
    slider.setAttribute('aria-valuetext', label);
    axis.textContent = label;
    const x = 397 - ((data.at - point.at) * 394) / range;
    marker.setAttribute('x1', String(x));
    marker.setAttribute('x2', String(x));
    marker.style.display = '';
  }
  function restore() {
    const at = selected.get(key);
    if (at !== undefined) show(nearest(at));
    else {
      slider.value = String(series.length - 1);
      const latest = series.at(-1)!;
      slider.setAttribute('aria-valuetext', time(latest.at) + ' · ' + fmt(latest[key]!));
      marker.style.display = 'none';
      axis.textContent = caption;
    }
  }
  const indexAt = (e: PointerEvent) => {
    const rect = svg.getBoundingClientRect(),
      at = data.at - range * (1 - (e.clientX - rect.left) / rect.width);
    return nearest(at);
  };
  svg.onpointermove = e => { if (e.pointerType === 'mouse') show(indexAt(e)); };
  svg.onpointerdown = e => show(indexAt(e), true);
  svg.onpointerleave = restore;
  slider.oninput = () => show(slider.valueAsNumber, true);
  slider.onfocus = () => show(slider.valueAsNumber, true);
  restore();
  panel.append(slider);
  return panel;
}
export const monitoringPage: PageFactory = (root, api, refresh) => {
  const picker = root.querySelector('fieldset')!;
  const selectedHours = () => Number(picker.querySelector<HTMLInputElement>('input:checked')!.value);
  const updated = root.querySelector('[data-updated]')!;
  const health = root.querySelector<HTMLElement>('[data-health]')!;
  const connection = health.querySelector<HTMLElement>('[data-connection]')!;
  const selected = new Map<string, number>();
  picker.onchange = () => { selected.clear(); refresh(); };
  return async () => {
    const hours = selectedHours();
    const data = await api<Monitoring>('/api/monitoring?hours=' + hours);
    if (hours !== selectedHours()) return;
    const { counts, disk } = data;
    updated.textContent = '更新于 ' + time(data.at);
    const focusedTrend = document.activeElement instanceof HTMLInputElement ? document.activeElement.dataset.trendKey : undefined;
    root
      .querySelector('[data-charts]')!
      .replaceChildren(
        chart(
          '整机 CPU',
          'cpu',
          data.hostCpuPercent === null ? '采样中' : data.hostCpuPercent + '%',
          '工作台进程 ' + data.cpuPercent + '%（单核基准）',
          data,
          hours,
          selected,
        ),
        chart(
          '内存',
          'memory',
          percent(data.hostFreeBytes, data.hostTotalBytes),
          '总量 ' + size(data.hostTotalBytes) + ' · 工作台进程 ' + size(data.rssBytes) +
            (data.series.some(point => point.rssBytes != null) ? ' · 峰值 ' + size(Math.max(...data.series.map(point => point.rssBytes ?? 0))) : ''),
          data,
          hours,
          selected,
        ),
        chart(
          '数据盘',
          'disk',
          disk ? percent(disk.diskFreeBytes, disk.diskTotalBytes) : '无法读取',
          disk ? '可用 ' + size(disk.diskFreeBytes) + ' / ' + size(disk.diskTotalBytes) : '无法读取容量',
          data,
          hours,
          selected,
        ),
        chart(
          '活跃任务',
          'tasks',
          String(counts.active),
          '运行、取消、待审批或输入（' + counts.approval + '）· 另有排队 ' + counts.queued,
          data,
          hours,
          selected,
        ),
      );
    if (focusedTrend) root.querySelector<HTMLInputElement>(`[data-trend-key="${focusedTrend}"]`)?.focus({ preventScroll: true });
    connection.textContent = data.codexReady ? '已连接' : '已断开';
    connection.dataset.tone = data.codexReady ? 'good' : 'bad';
    const protocol = health.querySelector<HTMLElement>('[data-codex-protocol]');
    if (protocol) protocol.textContent = formatCodexUserAgent(data.codexProtocol?.userAgent);
    setServiceState(health.querySelector<HTMLElement>('[data-model-verification]')!, modelStatuses[data.modelState]);
    const lastVerification = health.querySelector<HTMLElement>('[data-model-verified-at]')!;
    const verifiedAt = data.modelVerifiedAt ? Date.parse(data.modelVerifiedAt) : NaN;
    lastVerification.hidden = !Number.isFinite(verifiedAt) || !['ready', 'failed', 'timeout'].includes(data.modelState);
    lastVerification.textContent = lastVerification.hidden ? '' : '最近验证 ' + time(verifiedAt);
    const bots = data.bots.map(bot => {
      const item = el('span', '', 'service-bot');
      const status = el('span', '', 'tag service-connection');
      setServiceState(status, bot.state === 'online' && !bot.ownerBound
        ? ['已连接 · 待绑定', 'warn']
        : botStatuses[bot.state]);
      item.append(el('span', bot.platform === 'feishu' ? '飞书' : '钉钉'), status);
      return item;
    });
    health.querySelector('[data-bot-statuses]')!.replaceChildren(...bots);
    health.querySelector<HTMLElement>('[data-idle-connections]')!.hidden = Boolean(data.webSockets || data.eventStreams || data.terminals);
    health.querySelector<HTMLElement>('[data-pending-row]')!.hidden = data.pendingChecks === 0;
    const uptimeHours = Math.floor(data.uptimeSeconds / 3600);
    const uptimeMinutes = Math.floor(data.uptimeSeconds / 60) % 60;
    const values = {
      restarts: `本次运行重启 ${data.codexRestarts} 次`,
      uptime: `${uptimeHours} 小时 ${uptimeMinutes} 分钟`,
      'web-sockets': data.webSockets,
      'event-streams': data.eventStreams,
      terminals: data.terminals,
      'http-latency': data.httpP95Ms == null ? '等待采样' : data.httpP95Ms + ' ms',
      'ws-latency': data.wsRttMs == null ? (data.webSockets ? '等待采样' : '无连接') : data.wsRttMs + ' ms',
      'first-response': data.firstResponseP95Ms == null ? '暂无回复样本' : data.firstResponseP95Ms + ' ms',
      'history-latency': data.historyListP95Ms == null ? '等待采样' : data.historyListP95Ms + ' ms',
      'realtime-bytes': data.realtimeBytes == null ? '暂无数据' : size(data.realtimeBytes),
      'terminal-resumes': data.terminalResumes ?? '暂无数据',
      'heartbeat-timeouts': data.wsHeartbeatTimeouts ?? '暂无数据',
      'event-loop-delay': data.eventLoopDelayMaxMs == null ? '等待采样' : data.eventLoopDelayMaxMs + ' ms',
      'app-server-memory': data.appServerRssBytes == null ? '暂无进程数据' : size(data.appServerRssBytes),
      'resource-memory': data.resourceLimits ? size(data.resourceLimits.memoryLimitBytes) : '暂无配置数据',
      'resource-cpu': data.resourceLimits?.cpuCores == null ? '暂无配置数据' : data.resourceLimits.cpuCores.toFixed(1).replace(/\.0$/, '') + ' 核',
      'memory-pressure': data.memoryPressure == null ? '暂无数据' : data.memoryPressure + '%',
      'pressure-reclaims': data.pressureReclaims ?? '暂无数据',
      'storage-attachments': data.storageUsage ? size(data.storageUsage.attachments) : '等待统计',
      'storage-sessions': data.storageUsage ? size(data.storageUsage.sessions) : '等待统计',
      'storage-databases': data.storageUsage ? size(data.storageUsage.databases) : '等待统计',
      'storage-logs': data.storageUsage ? size(data.storageUsage.logs) : '等待统计',
      'storage-sample': data.storageUsage ? (data.storageUsage.partial ? '部分统计 · ' : '') + time(data.storageUsage.at) : '正在统计',
      'rpc-pending': data.rpcPending ?? '暂无数据',
      'rpc-queued': data.rpcQueued ?? '暂无数据',
      'rpc-overloaded': data.rpcOverloaded ?? '暂无数据',
      'rpc-timeouts': data.rpcTimeouts ?? '暂无数据',
      'runtime-browser': data.runtimeBrowserAvailable ? '可用' : '不可用',
      'runtime-computer': data.runtimeComputerAvailable ? '可用' : '不可用',
      'runtime-sessions': data.runtimeBrowserSessions ?? '暂无数据',
      'runtime-busy': data.runtimeBusyOperations ?? '暂无数据',
      'runtime-failures': data.runtimeFailures ?? '暂无数据',
      'runtime-cancellations': data.runtimeCancellations ?? '暂无数据',
      'runtime-timeouts': data.runtimeTimeouts ?? '暂无数据',
      completed: counts.completed,
      failed: counts.failed,
      cancelled: counts.cancelled,
      'pending-checks': data.pendingChecks,
    };
    for (const [field, value] of Object.entries(values)) {
      health.querySelector(`[data-${field}]`)!.textContent = String(value);
    }
    const httpLatency = health.querySelector<HTMLElement>('[data-http-latency]')!;
    if (data.httpSampleCount != null) httpLatency.title = `最近 ${data.httpSampleCount} 个非 SSE HTTP 响应的第 95 百分位耗时`;
    health.hidden = false;
  };
};
