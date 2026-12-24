import type { Translator } from '../types';
import { renderFileMarkdown } from '../conversation/rendering.ts';

export function mountPreview({ $, t }: { $: typeof import('../core/runtime').$; t: Translator }) {
  let imageViewerReturnFocus: HTMLElement | null = null;
  function closeImageViewer() {
    const dialog = $('#imageViewer');
    if (dialog.open) dialog.close();
  }
  function openImageViewer(source: string, title = 'Image', path = '') {
    const dialog = $('#imageViewer'),
      image = $('#imageViewerImage');
    imageViewerReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    $('#imageViewerTitle').textContent = title || 'Image';
    $('#imageViewerPath').textContent = path || title || '';
    $('#imageViewerError').hidden = true;
    image.hidden = false;
    image.alt = title || '';
    image.src = source;
    $('#imageViewerOriginal').href = source;
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() => $('#closeImageViewer').focus());
  }
  const MAX_FILE_PREVIEW_BYTES = 512 * 1024;
  let filePreviewRequest: AbortController | undefined;
  async function readFilePreview(response: Response) {
    const reader = response.body!.getReader(),
      decoder = new TextDecoder();
    let bytes = 0,
      text = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) return { text: text + decoder.decode(), truncated: false };
      const remaining = MAX_FILE_PREVIEW_BYTES - bytes;
      if (value.byteLength > remaining) {
        text += decoder.decode(value.subarray(0, remaining));
        await reader.cancel();
        return { text, truncated: true };
      }
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  }
  function showFilePreviewText(
    container: HTMLElement,
    text: string,
    lineStart: number | null,
    lineEnd: number | null,
  ) {
    const pre = document.createElement('pre');
    pre.className = 'file-preview-text';
    container.replaceChildren(pre);
    const lines = lineStart ? text.split('\n') : null;
    if (!lines || !lineStart || lineStart > lines.length) {
      pre.textContent = text;
      return;
    }
    const end = Math.max(lineStart, lineEnd || 0),
      mark = document.createElement('mark');
    mark.textContent = lines.slice(lineStart - 1, end).join('\n');
    const prefix = lineStart > 1 ? lines.slice(0, lineStart - 1).join('\n') + '\n' : '';
    const suffix = end < lines.length ? '\n' + lines.slice(end).join('\n') : '';
    pre.append(prefix, mark, suffix);
    mark.scrollIntoView({ block: 'center' });
  }
  async function openFilePreview(link: HTMLAnchorElement) {
    if (!link.dataset.filePreview) return;
    const url = URL.canParse(link.dataset.filePreview, location.origin)
      ? new URL(link.dataset.filePreview, location.origin)
      : null;
    if (!url) return;
    if (url.origin !== location.origin || url.pathname !== '/api/files/download') return;
    const dialog = $('#filePreview'),
      status = $('#filePreviewStatus'),
      content = $('#filePreviewContent');
    const path = link.dataset.fileReference || link.dataset.fileDownload || '';
    const filename = link.getAttribute('download') || path.split(/[\\/]/).at(-1) || t('File preview');
    const lineStart = Number(link.dataset.fileLineStart) || null,
      lineEnd = Number(link.dataset.fileLineEnd) || null;
    filePreviewRequest?.abort();
    const request = new AbortController();
    filePreviewRequest = request;
    $('#filePreviewTitle').textContent = filename;
    $('#filePreviewPath').textContent = path;
    const download = $('#filePreviewDownload');
    download.href = url.href;
    download.download = filename;
    content.className = '';
    content.replaceChildren();
    status.hidden = false;
    status.textContent = t('Loading preview…');
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLElement>('.file-preview-stage')!.scrollTop = 0;
    try {
      const response = await fetch(url, { signal: request.signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Preview unavailable');
      const { text, truncated } = await readFilePreview(response);
      if (request.signal.aborted) return;
      status.hidden = !truncated && Boolean(text);
      status.textContent = t(
        truncated ? 'Showing the first 512 KiB. Download for the full file.' : 'This file is empty',
      );
      if (link.hasAttribute('data-file-markdown') && !lineStart) {
        content.className = 'message-text';
        content.innerHTML = renderFileMarkdown(text);
        for (const anchor of content.querySelectorAll<HTMLAnchorElement>('a[href]')) {
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
        }
      } else showFilePreviewText(content, text, lineStart, lineEnd);
    } catch {
      if (request.signal.aborted) return;
      status.hidden = false;
      status.textContent = t('File preview could not be loaded');
    }
  }
  $('#filePreview').addEventListener('click', (event: Event) => {
    if (event.target === event.currentTarget) (event.currentTarget as HTMLDialogElement).close();
  });
  $('#filePreview').addEventListener('close', () => {
    if (!$('#filePreview').open) filePreviewRequest?.abort();
  });
  $('#closeImageViewer').onclick = closeImageViewer;
  $('#imageViewerImage').onload = () => {
    $('#imageViewerImage').hidden = false;
    $('#imageViewerError').hidden = true;
  };
  $('#imageViewerImage').onerror = () => {
    $('#imageViewerImage').hidden = true;
    $('#imageViewerError').hidden = false;
  };
  $('#imageViewer').addEventListener('click', (event: Event) => {
    if (event.target === event.currentTarget) closeImageViewer();
  });
  $('#imageViewer').addEventListener('close', () => {
    const image = $('#imageViewerImage');
    image.removeAttribute('src');
    if (imageViewerReturnFocus?.isConnected) imageViewerReturnFocus.focus();
    imageViewerReturnFocus = null;
  });

  return { closeImageViewer, openImageViewer, openFilePreview };
}
