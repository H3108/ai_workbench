import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureEnvironment, removeTestDirectory } from './browser-runtime.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Could not allocate test port'));
      server.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitFor(check, timeout = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try { if (await check()) return; } catch {}
    await Bun.sleep(50);
  }
  throw new Error('Timed out waiting for temporary server');
}

function requestPath(port, path) {
  return new Promise((resolve, reject) => {
    const request = get({ hostname: '127.0.0.1', port, path, headers: { connection: 'close' } }, response => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
      response.on('error', reject);
    });
    request.setTimeout(10_000, () => request.destroy(new Error('Request timed out')));
    request.on('error', reject);
  });
}

const port = await freePort();
const state = await mkdtemp(join(tmpdir(), 'workbench-url-'));
const server = Bun.spawn([process.execPath, 'run', 'server/index.ts'], {
  cwd: root,
  env: { ...fixtureEnvironment(state), AI_WORKBENCH_MOCK_CLOUD: '0', HOST: '127.0.0.1', PORT: String(port) },
  stdout: 'pipe',
  stderr: 'pipe',
});

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).ok);
  const { status, headers, body } = await requestPath(port, '//[');
  const health = await fetch(`http://127.0.0.1:${port}/api/health`);
  const result = { status, contentType: headers['content-type'], noStore: headers['cache-control'] === 'no-store', nosniff: headers['x-content-type-options'] === 'nosniff', body: body.trim(), health: health.status, exitCode: server.exitCode ?? null };
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 400 || !/^application\/json; charset=utf-8$/i.test(result.contentType || '') || !result.noStore || !result.nosniff || result.body !== '{"error":"Invalid request URL"}' || result.health !== 200 || result.exitCode !== null) process.exitCode = 1;
} finally {
  server.kill();
  await server.exited;
  await removeTestDirectory(state);
}
