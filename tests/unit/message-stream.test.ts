import { expect, test } from 'bun:test';
import { createMessageStream } from '../../public/codex/conversation/message-stream.ts';

function fixture() {
  const frames: (() => void)[] = [];
  const renders: string[] = [];
  let scrolls = 0;
  const stream = createMessageStream((text, { cwd }) => {
    renders.push(cwd);
    return '<p>' + text + '</p>';
  }, () => scrolls++, callback => frames.push(callback));
  return { stream, frames, renders, scrolls: () => scrolls };
}

function body() {
  return { dataset: { raw: '' }, innerHTML: '', isConnected: true };
}

test('a burst renders once per message in the next frame with one scroll', () => {
  const { stream, frames, renders, scrolls } = fixture();
  const first = body(), second = body();
  for (let i = 0; i < 100; i++) stream.append(first, '片', '/one');
  stream.append(second, 'other', '/two');
  expect(first.dataset.raw).toBe('片'.repeat(100));
  expect(frames).toHaveLength(1);
  expect(renders).toHaveLength(0);
  frames.shift()!();
  expect(renders).toEqual(['/one', '/two']);
  expect(first.innerHTML).toBe('<p>' + '片'.repeat(100) + '</p>');
  expect(second.innerHTML).toBe('<p>other</p>');
  expect(scrolls()).toBe(1);
  stream.append(second, '!', '/two');
  frames.shift()!();
  expect(second.innerHTML).toBe('<p>other!</p>');
});

test('completion, detached messages and thread switches supersede stale deltas', () => {
  const { stream, frames, renders, scrolls } = fixture();
  const finished = body(), detached = body();
  stream.append(finished, 'draft', '/one');
  stream.discard(finished);
  finished.innerHTML = '<img>';
  stream.append(detached, 'old', '/one');
  detached.isConnected = false;
  frames.shift()!();
  stream.append(body(), 'old thread', '/one');
  stream.clear();
  frames.shift()!();
  expect(finished.innerHTML).toBe('<img>');
  expect(renders).toHaveLength(0);
  expect(scrolls()).toBe(0);
});
