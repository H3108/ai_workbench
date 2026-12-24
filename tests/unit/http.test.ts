import { expect, test } from 'bun:test';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { readJsonBody } from '../../server/web/http';

function request(...chunks: Buffer[]) {
  return Readable.from(chunks, { objectMode: false }) as IncomingMessage;
}

test('request limits count UTF-8 bytes across chunk boundaries', async () => {
  const body = Buffer.from('{"message":"工作台"}');
  const chunks = [body.subarray(0, 13), body.subarray(13, 15), body.subarray(15)];
  expect(await readJsonBody(request(...chunks), body.length)).toEqual({ message: '工作台' });
  await expect(readJsonBody(request(...chunks), body.length - 1)).rejects.toThrow('too large');
});

test('empty JSON requests default to an object and malformed JSON is rejected', async () => {
  expect(await readJsonBody(request())).toEqual({});
  await expect(readJsonBody(request(Buffer.from('{')))).rejects.toThrow('Invalid JSON');
});
