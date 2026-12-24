import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { allocateTestPort, fixtureEnvironment, removeTestDirectory, root, stopTestServer } from '../e2e/browser-runtime.mjs';
import { verifyFixtureModel } from '../e2e/verified-model-fixture.mjs';
import { waitForAppServer } from '../support/app-server.ts';

const seconds = Number(Bun.argv[2] || 60);
if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 72 * 3600) throw new Error('Set a test duration between 1 and 259200 seconds');
const state = await mkdtemp(join(tmpdir(), 'workbench-soak-'));
const project = join(state, 'project');
await mkdir(project);
const port = await allocateTestPort();
const origin = `http://127.0.0.1:${port}`;
let server;
let stderr;
const env = { ...fixtureEnvironment(state), HOST: '127.0.0.1', PORT: String(port), AI_WORKBENCH_PROJECT_DIR: project,
  AI_WORKBENCH_MEMORY_LIMIT_MB: process.env.AI_WORKBENCH_MEMORY_LIMIT_MB || '1024', AI_WORKBENCH_CPU_LIMIT: process.env.AI_WORKBENCH_CPU_LIMIT || '1' };

async function start() {
  server = Bun.spawn([process.execPath, 'dist/server.js'], { cwd: root, env, stdout: 'ignore', stderr: 'pipe' });
  stderr = new Response(server.stderr).text();
  await waitForAppServer(server, origin);
}
async function stop() {
  if (!server) return;
  await stopTestServer(server);
  const errors = await stderr;
  if (errors) console.log('server diagnostic bytes', Buffer.byteLength(errors));
  server = undefined;
}
async function read(path, options) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(15_000), ...options });
  assert.equal(response.status, 200, path);
  return response.json();
}
async function rpc(method, params) {
  const reply = await read('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method, params }) });
  assert.equal(reply.type, 'rpc/result', `${method} failed`);
  return reply.result;
}
async function turn(model, index) {
  const { thread } = await rpc('thread/start', { cwd: project, model, approvalPolicy: 'never', sandbox: 'read-only' });
  const request = { threadId: thread.id, input: [{ type: 'text', text: `Soak test ${index}: reply OK.` }], model,
    approvalPolicy: 'never', webuiSubmissionId: randomBytes(16).toString('hex') };
  const started = await rpc('turn/start', request);
  const duplicate = await rpc('turn/start', request);
  assert.equal(started.turn.id, duplicate.turn.id);
  for (let attempt = 0; attempt < 60; attempt++) {
    const snapshot = await rpc('host/thread/snapshot', { threadId: thread.id });
    if (snapshot.turn?.id === started.turn.id && snapshot.turn.status === 'completed') return;
    await Bun.sleep(500);
  }
  throw new Error('Timed out waiting for simulated turn');
}
async function connections() {
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('WS timeout')); }, 10000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'ping' })));
    ws.on('message', raw => {
      if (JSON.parse(raw.toString()).type === 'pong') { clearTimeout(timer); ws.close(); resolve(); }
    });
    ws.on('error', error => { clearTimeout(timer); reject(error); });
  });
  const response = await fetch(origin + '/api/events', { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  let text = '';
  try {
    while (!text.includes('bridge/status')) {
      const block = await reader.read();
      if (block.done) break;
      text += new TextDecoder().decode(block.value);
    }
    assert.ok(text.includes('bridge/status'));
  } finally { await reader.cancel().catch(() => {}); }
}

try {
  await start();
  await verifyFixtureModel(origin, async model => {
    await turn(model, 0);
    const before = await read('/api/metrics');
    // Kill only the App Server belonging to this disposable fixture.
    assert.ok(before.appServerPid > 1);
    if (process.platform === 'win32') {
      const result = Bun.spawnSync(['taskkill.exe', '/PID', String(before.appServerPid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' });
      assert.equal(result.exitCode, 0);
    } else process.kill(before.appServerPid, 'SIGKILL');
    for (let attempt = 0; attempt < 120; attempt++) {
      const metrics = await read('/api/metrics');
      if (metrics.codexReady && metrics.codexRestarts > before.codexRestarts && metrics.appServerPid !== before.appServerPid) break;
      if (attempt === 119) throw new Error('App Server did not recover');
      await Bun.sleep(500);
    }
    await turn(model, 1);
    await stop();
    await start();
    assert.equal((await read('/api/workbench/status')).model, 'ready');
    await connections();
    console.log('App Server crash and Workbench restart recovered');

    const startAt = Date.now(), end = startAt + seconds * 1000;
    const routes = ['/api/health', '/api/monitoring', '/api/metrics', '/api/tasks?view=conversations&summary=1', '/api/automation'];
    let requests = 0, errors = 0, turns = 0, lastReport = 0, peakRss = 0, dayChecked = false;
    console.log(JSON.stringify({ phase: 'started', at: new Date(startAt).toISOString(), seconds, port, resources: (await read('/api/metrics')).resourceLimits }));
    const workers = Array.from({ length: 4 }, async (_, client) => {
      let index = client;
      while (Date.now() < end) {
        try { await read(routes[index++ % routes.length]); requests++; }
        catch { errors++; }
        await Bun.sleep(2000);
      }
    });
    let nextTurn = startAt;
    while (Date.now() < end) {
      const now = Date.now();
      if (now >= nextTurn) { await turn(model, ++turns + 1); await connections(); nextTurn = now + 600_000; }
      if (now - lastReport >= 60_000 || lastReport === 0) {
        const metrics = await read('/api/metrics');
        peakRss = Math.max(peakRss, metrics.rssBytes);
        console.log(JSON.stringify({ phase: 'sample', elapsedSeconds: Math.floor((now - startAt) / 1000), requests, errors, turns, rssBytes: metrics.rssBytes,
          peakRss, httpP95Ms: metrics.httpP95Ms, rpcTimeouts: metrics.rpcTimeouts, restarts: metrics.codexRestarts, storage: metrics.storageUsage,
          lastDatabaseMaintenanceAt: metrics.lastDatabaseMaintenanceAt }));
        if (!dayChecked && now - startAt >= 24 * 3600 * 1000) {
          dayChecked = true;
          console.log(JSON.stringify({ phase: '24-hour-checkpoint', requests, errors, turns, peakRss, passed: errors === 0 && metrics.codexRestarts === 0 && metrics.rpcTimeouts === 0 }));
        }
        lastReport = now;
      }
      await Bun.sleep(Math.min(1000, Math.max(1, end - Date.now())));
    }
    await Promise.all(workers);
    const final = await read('/api/metrics');
    assert.equal(errors, 0);
    assert.equal(final.codexRestarts, 0);
    assert.equal(final.rpcTimeouts, 0);
    console.log(JSON.stringify({ phase: 'passed', seconds, requests, errors, turns, peakRss, finalRss: final.rssBytes, httpP95Ms: final.httpP95Ms }));
  });
} finally { await stop(); await removeTestDirectory(state); }
