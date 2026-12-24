// Keep the raw text available to reconciliation immediately, but only parse
// Markdown at most once per short update window. A completed item supersedes its deltas.
type MessageBody = { dataset: { raw?: string }; isConnected: boolean; innerHTML: string; ownerDocument?: Document; append?: (...nodes: Node[]) => void };
type RenderedPrefix = { offset: number; tail: HTMLElement; cwd: string };
export function createMessageStream(
  render: (text: string, context: { cwd: string }) => string,
  afterRender: () => void,
  schedule: (flush: () => void) => void = flush => { setTimeout(() => requestAnimationFrame(flush), 32); },
) {
  const pending = new Map<MessageBody, string>();
  let prefixes = new WeakMap<MessageBody, RenderedPrefix>();
  let scheduled = false;

  function flush() {
    scheduled = false;
    let changed = false;
    for (const [body, cwd] of pending) {
      if (!body.isConnected) continue;
      const raw = body.dataset.raw ?? '';
      let prefix = prefixes.get(body);
      if (!prefix?.tail.isConnected || prefix.cwd !== cwd || prefix.offset > raw.length) prefix = undefined;
      const rest = raw.slice(prefix?.offset ?? 0);
      // Plain completed paragraphs can be kept in place. Keep complex Markdown
      // in the active tail so fenced code, lists, math and references render together.
      let boundary = 0;
      if (rest.length > 8192 && body.ownerDocument && body.append) {
        const paragraphs = /[^\n]+(?:\n(?!\n)[^\n]+)*\n\n+/gy;
        let match: RegExpExecArray | null;
        while ((match = paragraphs.exec(rest))) {
          if (/[`$\\<>\[\]*_~#|]|(?:^|\n)\s*(?:[-+]|\d+[.)])\s|(?:^|\n)\s{4}/.test(match[0])) break;
          boundary = paragraphs.lastIndex;
          if (boundary >= 4096) break;
        }
        if (boundary && boundary < rest.length) {
          if (!prefix) {
            body.innerHTML = '';
            const tail = body.ownerDocument.createElement('div');
            tail.style.display = 'contents';
            body.append(tail);
            prefix = { offset: 0, tail, cwd };
            prefixes.set(body, prefix);
          }
          prefix.tail.insertAdjacentHTML('beforebegin', render(rest.slice(0, boundary), { cwd }));
          prefix.offset += boundary;
        }
      }
      if (prefix) prefix.tail.innerHTML = render(raw.slice(prefix.offset), { cwd });
      else body.innerHTML = render(raw, { cwd });
      changed = true;
    }
    pending.clear();
    if (changed) afterRender();
  }

  return {
    append(body: MessageBody, delta: string, cwd: string) {
      body.dataset.raw = (body.dataset.raw || '') + delta;
      pending.set(body, cwd);
      if (scheduled) return;
      scheduled = true;
      schedule(flush);
    },
    discard(body: MessageBody) {
      pending.delete(body);
      prefixes.delete(body);
    },
    clear() {
      pending.clear();
      prefixes = new WeakMap();
    },
  };
}
