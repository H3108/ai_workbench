import type { AgentData } from '../types';
import { marked } from 'marked';
import createDOMPurify from 'dompurify';

const escapeHtml = (value = '') =>
  String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char]!,
  );

const stash = (store: string[], html: string) => {
  const token = `\u0000CODEX${store.length}\u0000`;
  store.push(html);
  return token;
};

const decodeAttribute = (value = '') =>
  String(value)
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');

export function agentMessageText(item: AgentData = {}, fallback = '') {
  let text;
  if (typeof item.text === 'string') text = item.text;
  else if (typeof item.content === 'string') text = item.content;
  else if (!Array.isArray(item.content)) text = fallback;
  else
    text =
      item.content
        .map((part: string | AgentData) => {
          if (typeof part === 'string') return part;
          if (!part || typeof part !== 'object') return '';
          return typeof part.text === 'string'
            ? part.text
            : typeof part.content === 'string'
              ? part.content
              : typeof part.value === 'string'
                ? part.value
                : '';
        })
        .join('') || fallback;
  return stripAgentInternalMarkup(text);
}

export function stripAgentInternalMarkup(value = '') {
  const source = String(value || '');
  const cleaned = source.replace(/\n*<oai-mem-citation>\s*[\s\S]*?<\/oai-mem-citation>\s*/gi, '');
  return cleaned === source ? source : cleaned.trimEnd();
}

const TEXT_PREVIEW_EXTENSION =
  /(?:\.(?:md|markdown|txt|log(?:\.\d+)?|csv|tsv|jsonl?|ya?ml|toml|ini|xml|html?|css|scss|[cm]?js|tsx?|jsx|py|rb|go|rs|java|kt|c|cpp|h|hpp|sh|bash|zsh|sql|diff|patch)|(?:^|\/)(?:Dockerfile|Makefile))$/i;
const MARKDOWN_EXTENSION = /\.(?:md|markdown)$/i;

export function parseFileReference(href = '') {
  const value = decodeAttribute(href);
  if (!value || /^(?:https?:|mailto:|#)/i.test(value)) return null;
  const path = value.replace(/^file:\/\//i, '').replace(/^sandbox:/i, '');
  const match = path.match(/^([^?#]+?)(?::(\d+)(?:-(\d+))?)?$/);
  if (!match) return null;
  const absoluteOrExplicit = /^(?:\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/])/.test(match[1]);
  if (
    !absoluteOrExplicit &&
    (/^[a-z][a-z0-9+.-]*:/i.test(match[1]) ||
      (!IMAGE_EXTENSION.test(match[1]) && !TEXT_PREVIEW_EXTENSION.test(match[1])))
  )
    return null;
  return {
    path: match[1],
    lineStart: match[2] ? Number(match[2]) : null,
    lineEnd: match[3] ? Number(match[3]) : null,
  };
}

function citationSuffix(reference: AgentData) {
  if (reference.lineStart == null) return '';
  return `:${reference.lineStart}${reference.lineEnd == null ? '' : `-${reference.lineEnd}`}`;
}

const IMAGE_EXTENSION = /\.(?:avif|bmp|gif|jpe?g|png|webp)(?:$|[?#])/i;
const SAFE_DATA_IMAGE = /^data:image\/(?:avif|bmp|gif|jpeg|png|webp);base64,[a-z0-9+/=\s]+$/i;

export function isImageReference(value = '') {
  const source = decodeAttribute(value).trim();
  if (SAFE_DATA_IMAGE.test(source) || /^blob:/i.test(source)) return true;
  const reference = parseFileReference(source);
  return IMAGE_EXTENSION.test(reference?.path || source);
}

export function localImageUrl(path: string, cwd = '') {
  const query = new URLSearchParams({ path: String(path || '') });
  if (cwd) query.set('cwd', String(cwd));
  return `/api/images/local?${query}`;
}

export function localDownloadUrl(path: string, cwd = '') {
  const query = new URLSearchParams({ path: String(path || '') });
  if (cwd) query.set('cwd', String(cwd));
  return `/api/files/download?${query}`;
}

function imageSource(source: string, cwd = '', explicit = false) {
  const value = decodeAttribute(source).trim();
  if (/^https?:\/\//i.test(value) || /^blob:/i.test(value) || SAFE_DATA_IMAGE.test(value)) return value;
  const reference = parseFileReference(value);
  if (!reference || (!explicit && !isImageReference(reference.path))) return null;
  return localImageUrl(reference.path, cwd);
}

function imageTitle(source = '') {
  const reference = parseFileReference(source);
  const value = reference?.path || source;
  const name = String(value).split(/[\\/]/).filter(Boolean).at(-1) || 'Image';
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

export function renderImagePreview(source: string, { cwd = '', title = '', className = '' } = {}) {
  const src = imageSource(source, cwd, true);
  if (!src) return '';
  const reference = parseFileReference(source);
  const label = title || imageTitle(source);
  const thumbnail = reference ? src + '&thumbnail=1' : src;
  return `<button type="button" class="message-image-button${className ? ` ${escapeHtml(className)}` : ''}" data-image-src="${escapeHtml(src)}" data-image-title="${escapeHtml(label)}"${reference ? ` data-image-path="${escapeHtml(reference.path)}"` : ''} aria-label="View image: ${escapeHtml(label)}"><img class="message-image" src="${escapeHtml(thumbnail)}" alt="${escapeHtml(title)}" loading="lazy" decoding="async"></button>`;
}

function attributeValue(attributes: string, name: string) {
  const match = String(attributes).match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return decodeAttribute(match?.[1] ?? match?.[2] ?? match?.[3] ?? '');
}

function renderImages(html: string, cwd: string) {
  return html.replace(/<img\b([^>]*)>/gi, (_: string, attributes: string) => {
    const source = attributeValue(` ${attributes}`, 'src');
    const alt = attributeValue(` ${attributes}`, 'alt');
    return (
      renderImagePreview(source, { cwd, title: alt || imageTitle(source) }) ||
      `<span class="message-image-unavailable">${escapeHtml(alt || 'Image unavailable')}</span>`
    );
  });
}

function renderLinks(html: string, cwd: string) {
  return html.replace(
    /<a\s+[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
    (match: string, rawHref: string, label: string) => {
      const href = decodeAttribute(rawHref);
      const reference = parseFileReference(href);
      if (reference) return renderFileReference(reference, label, cwd);
      if (/^https?:\/\//i.test(href)) {
        const image = isImageReference(href);
        return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${image ? ` class="image-citation" data-image-src="${escapeHtml(href)}" data-image-title="${escapeHtml(imageTitle(href))}"` : ''}>${label}</a>`;
      }
      return match;
    },
  );
}

function renderFileReference(reference: AgentData, label: string, cwd: string) {
  const suffix = citationSuffix(reference);
  const image = isImageReference(reference.path);
  if (image) {
    const title = `View ${reference.path}${suffix}`;
    return `<a class="file-citation image-citation" href="#file-reference" data-file-reference="${escapeHtml(reference.path)}" data-image-src="${escapeHtml(localImageUrl(reference.path, cwd))}" data-image-title="${escapeHtml(imageTitle(reference.path))}" data-image-path="${escapeHtml(reference.path)}"${reference.lineStart == null ? '' : ` data-file-line-start="${reference.lineStart}"`}${reference.lineEnd == null ? '' : ` data-file-line-end="${reference.lineEnd}"`} title="${escapeHtml(title)}">${label}</a>`;
  }
  const preview = TEXT_PREVIEW_EXTENSION.test(reference.path);
  const url = escapeHtml(localDownloadUrl(reference.path, cwd));
  const previewAttributes = preview
    ? ` data-file-preview="${url}"${MARKDOWN_EXTENSION.test(reference.path) ? ' data-file-markdown' : ''}`
    : '';
  if (reference.lineStart == null) {
    const filename = imageTitle(reference.path);
    return `<a class="file-citation file-download" href="${url}" data-file-download="${escapeHtml(reference.path)}" download="${escapeHtml(filename)}"${previewAttributes} title="${escapeHtml(`${preview ? 'Preview' : 'Download'} ${reference.path}`)}">${label}</a>`;
  }
  const title = `Open ${reference.path}${suffix}`;
  return `<a class="file-citation" href="#file-reference" data-file-reference="${escapeHtml(reference.path)}" data-file-line-start="${reference.lineStart}"${reference.lineEnd == null ? '' : ` data-file-line-end="${reference.lineEnd}"`}${previewAttributes} title="${escapeHtml(title)}">${label}</a>`;
}

function protectLocalProtocolLinks(html: string) {
  const references: string[] = [];
  const protectedHtml = html.replace(
    /\bhref=("|')((?:file|sandbox):[^"']+)\1/gi,
    (_: string, quote: string, href: string) => {
      const index = references.push(href) - 1;
      return `href=${quote}#codex-local-reference-${index}${quote}`;
    },
  );
  return {
    html: protectedHtml,
    restore(value: string) {
      return value.replace(
        /href=("|')#codex-local-reference-(\d+)\1/gi,
        (match: string, quote: string, index: number) => {
          const href = references[Number(index)];
          return href == null ? match : `href=${quote}${escapeHtml(href)}${quote}`;
        },
      );
    },
  };
}

function protectCodexFileCitations(source: string, cwd: string, protectedBlocks: string[]) {
  return source.replace(/:codex-file-citation\{([^}\r\n]*)\}/gi, (directive: string, attributes: string) => {
    const path = attributeValue(` ${attributes}`, 'path');
    const reference = parseFileReference(path);
    if (!reference) return directive;
    return stash(protectedBlocks, renderFileReference(reference, escapeHtml(imageTitle(reference.path)), cwd));
  });
}

function candidateSource(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const data = value as AgentData;
  return candidateSource(data.url || data.path || data.src || data.imageUrl || data.image_url);
}

export function itemImageReferences(item: AgentData = {}) {
  const references: AgentData[] = [];
  const seen = new Set();
  const add = (value: string, title = '') => {
    const source = candidateSource(value).trim();
    if (!source || seen.has(source)) return;
    seen.add(source);
    references.push({ source, title: title || imageTitle(source) });
  };
  for (const path of item.imagePaths || []) add(path);
  if (/image/i.test(String(item.type || ''))) {
    for (const value of [item.path, item.imagePath, item.src, item.url, item.imageUrl, item.image_url])
      add(value, item.alt || item.title || item.name);
  }
  for (const part of Array.isArray(item.content) ? item.content : []) {
    if (!part || typeof part !== 'object' || !/image/i.test(String(part.type || ''))) continue;
    for (const value of [part.path, part.imagePath, part.src, part.url, part.imageUrl, part.image_url])
      add(value, part.alt || part.altText || part.title || part.name);
  }
  return references;
}

export function renderItemImages(
  item: AgentData = {},
  { cwd = '', className = 'message-image-grid', excludeText = '' } = {},
) {
  const images = itemImageReferences(item).filter((image) => !excludeText.includes(image.source));
  if (!images.length) return '';
  return `<div class="${escapeHtml(className)}">${images.map((image) => renderImagePreview(image.source, { cwd, title: image.title })).join('')}</div>`;
}

let mathRenderer: typeof import('katex').default | undefined;
let mathLoad: Promise<typeof import('katex').default> | undefined;

export function loadMathRenderer() {
  if (!mathLoad) {
    mathLoad = import('katex').then(({ default: renderer }) => {
      mathRenderer = renderer;
      if (typeof document !== 'undefined') {
        const href = '/vendor/katex/katex.min.css';
        if (!document.querySelector(`link[href="${href}"]`)) {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = href;
          document.head.append(link);
        }
        for (const node of document.querySelectorAll<HTMLElement>('[data-codex-math]')) {
          node.innerHTML = formatFormula(node.textContent || '', node.dataset.codexMath === 'display');
          delete node.dataset.codexMath;
        }
      }
      return renderer;
    }).catch(error => {
      mathLoad = undefined;
      throw error;
    });
  }
  return mathLoad;
}

function formatFormula(formula: string, displayMode: boolean) {
  return mathRenderer!.renderToString(formula, { displayMode, throwOnError: false, strict: 'ignore' });
}

function renderFormula(formula: string, displayMode: boolean, protectedBlocks: string[]) {
  const source = formula.trim();
  if (mathRenderer) return stash(protectedBlocks, formatFormula(source, displayMode));
  void loadMathRenderer().catch(() => {});
  return stash(protectedBlocks, `<span class="math-placeholder" data-codex-math="${displayMode ? 'display' : 'inline'}">${escapeHtml(source)}</span>`);
}

function renderMath(source: string, protectedBlocks: string[] = []) {
  let text = source.replace(/```([\w+-]*)\n([\s\S]*?)```/g, (_: string, lang: string, code: string) =>
    stash(
      protectedBlocks,
      `<pre><code class="language-${escapeHtml(lang || 'text')}">${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`,
    ),
  );
  text = text.replace(/`([^`\n]+)`/g, (_: string, code: string) =>
    stash(protectedBlocks, `<code>${escapeHtml(code)}</code>`),
  );
  // Codex also emits \(...\) and \[...\], which Markdown would otherwise strip the
  // backslashes from. Stash them before parsing so KaTeX owns the formula. A leading
  // double backslash is an escaped literal, not a delimiter.
  text = text.replace(/(?<!\\)\\\[([\s\S]+?)\\\]/g, (match: string, formula: string) =>
    formula.trim() ? renderFormula(formula, true, protectedBlocks) : match,
  );
  text = text.replace(/(?<!\\)\\\(([\s\S]+?)\\\)/g, (match: string, formula: string) =>
    formula.trim() ? renderFormula(formula, false, protectedBlocks) : match,
  );
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_: string, formula: string) =>
    renderFormula(formula, true, protectedBlocks),
  );
  text = text.replace(/(^|[^\\\w])\$([^$\n]+?)\$(?!\d)/g, (whole: string, prefix: string, formula: string) => {
    if (/^\d+(?:\.\d+)?(?:\s|$)/.test(formula.trim())) return whole;
    return prefix + renderFormula(formula, false, protectedBlocks);
  });
  return { text, protectedBlocks };
}

// CommonMark only recognizes **...** when the delimiter runs are "flanking". CJK
// ideographs are letters, not whitespace or punctuation, so 原**“重点”**后文 and
// **粗体。**中文 are rejected. Pad the outside of a span that borders CJK with an
// invisible whitespace sentinel so the run becomes flanking, then strip it again.
// The thin space must sit next to the delimiter, because a zero-width space is not
// whitespace and would hide the delimiter from the flanking check. Only the full
// pairs are stripped, so a genuine thin space in the content survives.
const CJK_CHAR = /[\u2E80-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
const CJK_PAD_BEFORE = '\u200B\u2009';
const CJK_PAD_AFTER = '\u2009\u200B';
const CJK_SENTINELS = /\u200B\u2009|\u2009\u200B/g;
const stripCjkSentinels = (html = '') => html.replace(CJK_SENTINELS, '');

function padCjkEmphasis(source = '') {
  return source.replace(/(?<!\*)\*\*(?!\*)[^\n]+?(?<!\*)\*\*/g, (span, offset, whole) => {
    const prev = offset > 0 ? whole[offset - 1] : '';
    const next = offset + span.length < whole.length ? whole[offset + span.length] : '';
    const padBefore = Boolean(prev) && !/\s/.test(prev) && CJK_CHAR.test(prev);
    const padAfter = Boolean(next) && !/\s/.test(next) && CJK_CHAR.test(next);
    if (!padBefore && !padAfter) return span;
    return `${padBefore ? CJK_PAD_BEFORE : ''}${span}${padAfter ? CJK_PAD_AFTER : ''}`;
  });
}

function sanitizeHtml(html: string) {
  if (typeof window !== 'undefined' && globalThis.DOMPurify) {
    return globalThis.DOMPurify.sanitize(html, {
      ADD_ATTR: ['target', 'rel'],
      FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed'],
    });
  }
  return html
    .replace(/<(script|style|iframe|object|embed)\b[\s\S]*?<\/\1>/gi, (value: string) => escapeHtml(value))
    .replace(/\s(?:on\w+|style)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|src)\s*=\s*(["'])\s*javascript:[\s\S]*?\1/gi, 'href="#"');
}

export function renderAssistantMarkdown(source = '', { cwd = '' } = {}) {
  const protectedBlocks: string[] = [];
  const { text: protectedText } = renderMath(stripAgentInternalMarkup(source), protectedBlocks);
  const text = protectCodexFileCitations(padCjkEmphasis(protectedText), cwd, protectedBlocks);
  marked.setOptions({ gfm: true, breaks: true });
  let html = marked.parse(text, { async: false });
  const localLinks = protectLocalProtocolLinks(html);
  html = localLinks.restore(sanitizeHtml(localLinks.html)).replace(/javascript\s*:/gi, '');
  html = html.replace(/\u0000CODEX(\d+)\u0000/g, (_, index) => protectedBlocks[Number(index)] || '');
  return stripCjkSentinels(renderLinks(renderImages(html, cwd), cwd));
}

export function renderFileMarkdown(source: string) {
  const html = marked.parse(source, { async: false, gfm: true, breaks: false });
  return createDOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'a',
      'blockquote',
      'br',
      'code',
      'del',
      'em',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'hr',
      'li',
      'ol',
      'p',
      'pre',
      'strong',
      'table',
      'tbody',
      'td',
      'th',
      'thead',
      'tr',
      'ul',
    ],
    ALLOWED_ATTR: ['href', 'title', 'start'],
    ALLOWED_URI_REGEXP: /^(?:https?:\/\/|mailto:)/i,
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
  });
}

export { escapeHtml };
