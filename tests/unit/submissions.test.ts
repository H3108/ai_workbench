import { expect, test } from 'bun:test';
import { createSubmissionReceipts } from '../../server/web/submissions';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTestDirectory } from '../e2e/browser-runtime.mjs';

test('submission receipt deduplicates concurrent writes and survives restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'submission-test-'));
  const path = join(directory, 'submissions.sqlite');
  let receipts = createSubmissionReceipts(path);
  const id = 'a'.repeat(32);
  const params = { webuiSubmissionId: id, threadId: 'one' };
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const run = async () => { calls++; await gate.promise; return { turn: { id: 'turn' } }; };
  try {
    const first = receipts.execute('turn/start', params, run);
    const second = receipts.execute('turn/start', params, run);
    expect(receipts.status(id).status).toBe('pending');
    expect(calls).toBe(1);
    gate.resolve();
    expect(await first).toEqual(await second);
    receipts.close();
    receipts = createSubmissionReceipts(path);
    expect(receipts.status(id).status).toBe('accepted');
    expect(await receipts.execute('turn/start', params, run)).toEqual({ turn: { id: 'turn' } });
    expect(calls).toBe(1);
    await expect(receipts.execute('turn/start', { ...params, threadId:'two' }, run)).rejects.toThrow('already used');
    const failed = 'b'.repeat(32);
    await expect(receipts.execute('turn/steer', { webuiSubmissionId: failed }, async () => { throw new Error('No active turn'); })).rejects.toThrow('No active turn');
    expect(receipts.status(failed).status).toBe('failed');
    const unknown = 'c'.repeat(32);
    await expect(receipts.execute('turn/start', { webuiSubmissionId: unknown }, async () => { throw new Error('Codex request timed out'); })).rejects.toThrow('timed out');
    expect(receipts.status(unknown).status).toBe('unknown');
    await expect(receipts.execute('turn/start', { webuiSubmissionId: unknown }, run)).rejects.toThrow('could not be confirmed');
    expect(calls).toBe(1);
  } finally { receipts.close(); await removeTestDirectory(directory); }
});

test('old successful replies are compacted without allowing the same submission to run again', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'submission-compact-'));
  let now = 1;
  const receipts = createSubmissionReceipts(join(directory, 'submissions.sqlite'), () => now);
  const id = 'd'.repeat(32);
  const input = { webuiSubmissionId: id, threadId: 'one' };
  let calls = 0;
  const run = async () => { calls++; return { turn: { id: 'turn', items: ['x'.repeat(100000)] } }; };
  try {
    await receipts.execute('turn/start', input, run);
    now += 31 * 86400000;
    expect(receipts.compact()).toBe(1);
    expect(receipts.status(id)).toEqual({ status: 'accepted', reply: undefined });
    await expect(receipts.execute('turn/start', input, run)).rejects.toThrow('already accepted');
    expect(calls).toBe(1);
  } finally { receipts.close(); await removeTestDirectory(directory); }
});
