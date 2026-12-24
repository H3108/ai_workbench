import { zhCNMessages as ZH_CN } from './i18n/zh-cn.js';
export const LOCALE_STORAGE_KEY = 'ai-workbench-locale';
const LEGACY_LOCALE_STORAGE_KEY = 'codex-webui-locale';
export const LOCALE_PREFERENCES = Object.freeze(['system', 'zh-CN', 'en']);

const ZH_CN_PATTERNS: [RegExp, (match: RegExpMatchArray) => string][] = [
  [/^Always allow (.+)$/, (match) => `始终允许 ${match[1]}`],
  [/^Allow ChatGPT to connect to (.+)\?$/, (match) => `允许 Codex 连接${match[1] === 'the internet' ? '互联网' : ' ' + match[1]}吗？`],
  [/^Allow ChatGPT to (connect to the internet and )?(view and edit|view|edit) the contents of (.+)\?$/, (match) => {
    const action = match[2] === 'view and edit' ? '查看并编辑' : match[2] === 'view' ? '查看' : '编辑';
    return `允许 Codex ${match[1] ? '连接互联网并' : ''}${action} ${match[3]} 的内容吗？`;
  }],
  [/^(.+) isn't on the current network allowlist$/, (match) => `${match[1]} 不在当前网络允许列表中`],
  [/^(\d+) changed files?$/, (match: RegExpMatchArray) => `${match[1]} 个文件已更改`],
  [/^Review (\d+) changed files?$/, (match: RegExpMatchArray) => `审阅 ${match[1]} 个已更改文件`],
  [/^Load earlier messages \((\d+)\)$/, (match: RegExpMatchArray) => `加载更早的消息（${match[1]}）`],
  [/^Worked for (.+)$/, (match: RegExpMatchArray) => `处理耗时 ${match[1]}`],
  [/^Reasoning: (.+)$/, (match: RegExpMatchArray) => `思考强度：${translate(match[1], 'zh-CN')}`],
  [/^Model: (.+)$/, (match: RegExpMatchArray) => `模型：${match[1]}`],
  [/^Context usage: (\d+)%$/, (match: RegExpMatchArray) => `上下文用量：${match[1]}%`],
  [/^(\d+)% full$/, (match: RegExpMatchArray) => `已使用 ${match[1]}%`],
  [/^(\d+)% used \((\d+)% left\)$/, (match: RegExpMatchArray) => `已使用 ${match[1]}%（剩余 ${match[2]}%）`],
  [/^(\d+)k \/ (\d+)k tokens used$/, (match: RegExpMatchArray) => `已使用 ${match[1]}k / ${match[2]}k 令牌`],
  [/^(\d+) images$/, (match: RegExpMatchArray) => `${match[1]} 张图片`],
  [/^(\d+) side tasks?$/, (match: RegExpMatchArray) => `${match[1]} 个子任务`],
  [/^Ran (.+)$/, (match: RegExpMatchArray) => `已运行 ${match[1]}`],
  [/^Stopped (.+)$/, (match: RegExpMatchArray) => `已停止 ${match[1]}`],
  [/^Exit code (\d+)$/, (match: RegExpMatchArray) => `退出码 ${match[1]}`],
  [/^Remove (.+)$/, (match: RegExpMatchArray) => `移除 ${match[1]}`],
];

export function resolveLocale(preference = 'system', languages: readonly string[] = []) {
  if (preference === 'zh-CN') return 'zh-CN';
  if (preference === 'en') return 'en';
  const values = Array.isArray(languages) ? languages : [languages];
  return values.some((value) => /^zh(?:-|$)/i.test(String(value || ''))) ? 'zh-CN' : 'en';
}

function interpolate(template: string, values: Record<string, unknown> = {}) {
  return String(template).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) =>
    key in values ? String(values[key]) : match,
  );
}

export function translate(message: string, locale = 'en', values: Record<string, unknown> = {}) {
  const source = interpolate(message, values);
  if (locale !== 'zh-CN') return source;
  const direct = ZH_CN[message] || ZH_CN[source];
  if (direct) return interpolate(direct, values);
  for (const [pattern, replacement] of ZH_CN_PATTERNS) {
    const match = source.match(pattern);
    if (match) return replacement(match);
  }
  return source;
}

export function createI18n({
  storage = globalThis.localStorage,
  languages = globalThis.navigator?.languages || [],
}: { storage?: Pick<Storage, 'getItem' | 'setItem'>; languages?: readonly string[] } = {}) {
  let preference = storage?.getItem?.(LOCALE_STORAGE_KEY) || storage?.getItem?.(LEGACY_LOCALE_STORAGE_KEY) || 'system';
  if (!LOCALE_PREFERENCES.includes(preference)) preference = 'system';
  let locale = resolveLocale(preference, languages);
  const listeners = new Set<(locale: string, preference: string) => void>();
  const api = {
    get preference() {
      return preference;
    },
    get locale() {
      return locale;
    },
    t(message: string, values?: Record<string, unknown>) {
      return translate(message, locale, values);
    },
    setPreference(next: string) {
      if (!LOCALE_PREFERENCES.includes(next)) return false;
      preference = next;
      locale = resolveLocale(preference, languages);
      storage?.setItem?.(LOCALE_STORAGE_KEY, preference);
      storage?.setItem?.(LEGACY_LOCALE_STORAGE_KEY, preference);
      for (const listener of listeners) listener(locale, preference);
      return true;
    },
    subscribe(listener: (locale: string, preference: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return api;
}

export { createDomI18n } from './i18n/dom.js';
export { ZH_CN as zhCNMessages };
