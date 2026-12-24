import type { createI18n } from '../i18n.js';

const DOM_I18N_EXCLUDE = [
  '[data-i18n-ignore]',
  "[contenteditable='true']",
  '.message-text',
  '.activity-detail',
  '.activity-output',
  '.approval-reason p',
  '.approval-subtitle',
  '.autocomplete-title',
  '.review-hunks',
  '.side-task-copy small',
  '.terminal-host',
  '.thread-item',
  '.user-message',
  '.thread-name',
  '.review-file-name',
  '.change-path',
  '.folder-item',
  'code',
  'pre',
  '#accountName',
  '#accountMenuName',
  '#accountMenuSubtitle',
  '#browserUrl',
  '#folderPathInput',
  '#folderSelection',
  '#imageViewerPath',
  '#projectName',
  '#projectPath',
  '#settingsAccountName',
  '#settingsAccountMeta',
  '#summaryWorkspace',
  '#threadPath',
  '#threadTitle',
].join(',');

const TRANSLATED_ATTRIBUTES = ['aria-label', 'placeholder', 'title'];

function translateTextValue(value: string, i18n: ReturnType<typeof createI18n>) {
  const source = String(value || '');
  const trimmed = source.trim();
  if (!trimmed) return source;
  const translated = i18n.t(trimmed);
  return translated === trimmed ? source : source.replace(trimmed, translated);
}

function isExcluded(node: Node) {
  const element = node?.nodeType === 1 ? (node as Element) : node?.parentElement;
  if (element?.closest?.('[data-i18n-ui]')) return false;
  return Boolean(element?.closest?.(DOM_I18N_EXCLUDE));
}

export function createDomI18n(i18n: ReturnType<typeof createI18n>, { root = globalThis.document } = {}) {
  if (!i18n || !root?.createTreeWalker) return { refresh() {}, disconnect() {} };

  const view = root.defaultView || globalThis;
  const NodeFilterApi = view.NodeFilter || globalThis.NodeFilter;
  const MutationObserverApi = view.MutationObserver || globalThis.MutationObserver;
  const textState = new WeakMap();
  const attributeState = new WeakMap();

  function translateTextNode(node: Node) {
    if (isExcluded(node)) return;
    const current = node.nodeValue || '';
    let state = textState.get(node);
    if (!state) {
      state = { source: current, last: current };
      textState.set(node, state);
    } else if (current !== state.last) {
      state.source = current;
    }
    const next = translateTextValue(state.source, i18n);
    state.last = next;
    if (current !== next) node.nodeValue = next;
  }

  function translateElementAttributes(element: HTMLElement) {
    if (isExcluded(element)) return;
    let states = attributeState.get(element);
    if (!states) {
      states = new Map();
      attributeState.set(element, states);
    }
    for (const name of TRANSLATED_ATTRIBUTES) {
      if (!element.hasAttribute?.(name)) continue;
      const current = element.getAttribute(name) || '';
      let state = states.get(name);
      if (!state) {
        state = { source: current, last: current };
        states.set(name, state);
      } else if (current !== state.last) {
        state.source = current;
      }
      const next = translateTextValue(state.source, i18n);
      state.last = next;
      if (current !== next) element.setAttribute(name, next);
    }
  }

  function translateSubtree(node: Node) {
    if (!node || isExcluded(node)) return;
    if (node.nodeType === 3) {
      translateTextNode(node);
      return;
    }
    if (node.nodeType === 1) translateElementAttributes(node as HTMLElement);
    const walker = root.createTreeWalker(node, NodeFilterApi.SHOW_ELEMENT | NodeFilterApi.SHOW_TEXT);
    while (walker.nextNode()) {
      const current = walker.currentNode;
      if (current.nodeType === 3) translateTextNode(current);
      else translateElementAttributes(current as HTMLElement);
    }
  }

  function refresh() {
    const documentElement = root.documentElement;
    if (documentElement) documentElement.lang = i18n.locale;
    translateSubtree(root.documentElement || root);
    documentElement?.classList.remove('i18n-pending');
  }

  const observer = MutationObserverApi
    ? new MutationObserverApi((records: MutationRecord[]) => {
        for (const record of records) {
          if (record.type === 'characterData') translateTextNode(record.target);
          else if (record.type === 'attributes') translateElementAttributes(record.target as HTMLElement);
          else for (const node of record.addedNodes) translateSubtree(node);
        }
      })
    : null;
  observer?.observe(root.documentElement || root, {
    attributes: true,
    attributeFilter: TRANSLATED_ATTRIBUTES,
    characterData: true,
    childList: true,
    subtree: true,
  });
  const unsubscribe = i18n.subscribe(refresh);
  refresh();

  return {
    refresh,
    disconnect() {
      observer?.disconnect();
      unsubscribe();
    },
  };
}
