import { expect, test } from 'bun:test';
import { createAttachmentLifecycle } from '../../server/workspace/attachment-lifecycle';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createResumableUpload } from '../../server/workspace/resumable-upload';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTestDirectory } from '../e2e/browser-runtime.mjs';

test('draft attachments expire while submitted and legacy attachments remain available', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'attachment-lifecycle-'));
  const root = join(directory, 'attachments');
  mkdirSync(root);
  const create = (name: string) => {
    const folder = mkdtempSync(join(root, 'attachment-'));
    const path = join(folder, name);
    writeFileSync(path, 'fixture');
    return path;
  };
  let time = 1000;
  const day = 86400000;
  const lifecycle = createAttachmentLifecycle(join(directory, 'attachments.sqlite'), root, () => time);
  try {
    const discarded = create('discarded.txt');
    const abandoned = create('abandoned.txt');
    const submitted = create('submitted.txt');
    const image = create('image.png');
    const legacy = create('legacy.txt');
    for (const path of [discarded, abandoned, submitted, image]) lifecycle.register(path);
    lifecycle.touch(discarded, true);
    lifecycle.retain([{ type: 'text', text: `Attached file: ${JSON.stringify(submitted)}` }, { type: 'localImage', path: image }]);
    time += day + 1;
    lifecycle.collect();
    expect(existsSync(discarded)).toBe(false);
    expect(existsSync(abandoned)).toBe(true);
    lifecycle.touch(abandoned);
    time += 6 * day;
    lifecycle.collect();
    expect(existsSync(abandoned)).toBe(true);
    time += day + 1;
    lifecycle.collect();
    expect(existsSync(abandoned)).toBe(false);
    for (const path of [submitted, image, legacy]) expect(existsSync(path)).toBe(true);
  } finally { lifecycle.close(); await removeTestDirectory(directory); }
});

test('upload sessions resume after a service restart and replay the completed receipt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'attachment-resume-'));
  const root = join(directory, 'attachments');
  const database = join(directory, 'attachments.sqlite');
  let time = 1000;
  let lifecycle = createAttachmentLifecycle(database, root, () => time);
  const server = createServer((request, response) =>
    handler(request, response, new URL(request.url!, 'http://localhost')));
  let handler = createResumableUpload(root, lifecycle);
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    const upload = async (offset: number, content: string, name = 'file.bin') => {
      const query = new URLSearchParams({id: '0123456789abcdef0123456789abcdef', name, size: '6', offset: String(offset)});
      const response = await fetch(`http://127.0.0.1:${address.port}/api/files/upload-chunk?${query}`, {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: content,
      });
      return { status: response.status, body: await response.json() };
    };
    expect(await upload(0, 'abc')).toEqual({ status: 200, body: { offset: 3 } });
    lifecycle.close();
    lifecycle = createAttachmentLifecycle(database, root, () => time);
    handler = createResumableUpload(root, lifecycle);
    expect(await upload(0, 'abc')).toEqual({ status: 409, body: { offset: 3 } });
    const completed = await upload(3, 'def');
    expect(completed.status).toBe(201);
    expect(readFileSync(completed.body.path, 'utf8')).toBe('abcdef');
    expect(await upload(3, 'def')).toEqual({ status: 200, body: completed.body });
    expect((await upload(3, 'def', 'other.bin')).status).toBe(409);
    time += 8 * 86400000;
    lifecycle.collect();
    expect(existsSync(completed.body.path)).toBe(false);
    expect(lifecycle.upload('0123456789abcdef0123456789abcdef')).toBeNull();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    lifecycle.close();
    await removeTestDirectory(directory);
  }
});
