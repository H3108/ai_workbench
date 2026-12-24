import { waitForAppServer } from '../support/app-server.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateTestPort, fixtureEnvironment, removeTestDirectory, root } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

const port = await allocateTestPort();
const origin = `http://127.0.0.1:${port}`;
const stateDir = await mkdtemp(join(tmpdir(), 'workbench-schedule-restart-'));
const project = join(stateDir, 'project');
await mkdir(project);
const entry = Bun.argv.includes('--built') ? 'dist/server.js' : 'server/index.ts';
let server;
let stderr;
async function start() {
  server = Bun.spawn([process.execPath, entry], {
    cwd: root,
    env: {
      ...fixtureEnvironment(stateDir), HOST: '127.0.0.1', PORT: String(port),
      AI_WORKBENCH_PROJECT_DIR: project,
    },
    stdout: 'ignore', stderr: 'pipe',
  });
  stderr = new Response(server.stderr).text();
  await waitForAppServer(server, origin);
}
async function stop() {
  if (!server) return;
  if (server.exitCode === null) {
    if (process.platform === 'win32') {
      await Bun.spawn(['taskkill.exe', '/PID', String(server.pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' }).exited;
    } else server.kill();
  }
  await server.exited;
  const errors = await stderr;
  if (errors) console.error(errors.slice(-1500));
  server = undefined;
}
async function poll(read, description) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    if (await read()) return;
    await Bun.sleep(100);
  }
  assert.fail('Timed out waiting for ' + description);
}
async function get(path) {
  const response = await fetch(origin + path);
  assert.equal(response.status, 200, path);
  return response.json();
}
async function add(name, nextAt) {
  const response = await fetch(origin + '/api/automation', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'add', cwd: project, name, prompt: name, nextAt, cadence: 'once', enabled: true }),
  });
  assert.equal(response.status, 200, await response.text());
  return (await get('/api/automation')).schedules.find(schedule => schedule.name === name).id;
}
const probes = [];
const inputs = [];
const reconnectProbe = Promise.withResolvers();
const runCount = name => inputs.filter(text => text === name).length;
async function expectSingleRun(id, name) {
  const path = '/api/tasks?scheduleId=' + id;
  await poll(async () => (await get(path)).tasks.some(task => task.status === 'completed'), name);
  const tasks = (await get(path)).tasks;
  assert.equal(tasks.length, 1);
  assert.equal(runCount(name), 1);
}

try {
  await start();
  await verifyFixtureModel(origin, async () => {
    const first = 'Run after Workbench restart';
    const nextAt = Date.now() + 5000;
    const firstId = await add(first, nextAt);
    await stop();
    await Bun.sleep(Math.max(0, nextAt - Date.now() + 100));
    await start();
    await expectSingleRun(firstId, first);
    assert.equal(probes.length, 1, 'the saved verification should survive a restart');

    const { gateway } = await get('/api/workbench/status');
    const changed = await fetch(origin + '/api/workbench/login/custom-api', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: gateway.baseUrl, model: 'workbench-fixture-replacement' }),
    });
    assert.equal(changed.status, 200);
    assert.equal((await changed.json()).model, 'unchecked');
    const changedModel = 'Run after default model changes';
    const changedId = await add(changedModel, Date.now() + 1500);
    await poll(async () => (await get('/api/automation')).modelState === 'checking', 'automatic model verification');
    assert.equal(runCount(changedModel), 0);
    reconnectProbe.resolve();
    await expectSingleRun(changedId, changedModel);
    assert.equal(probes.length, 2);

    if (process.platform === 'linux') {
      const childPids = Bun.spawnSync(['ps', '-o', 'pid=', '--ppid', String(server.pid)]).stdout.toString().trim().split(/\s+/);
      assert.equal(childPids.length, 1);
      const pid = Number(childPids[0]);
      assert.ok(Number.isInteger(pid) && pid > 1);
      const command = (await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0');
      assert.deepEqual(command.slice(1, 3), ['app-server', '--stdio']);
      const second = 'Run after Codex restart';
      const secondId = await add(second, Date.now() + 5000);
      process.kill(pid, 'SIGKILL');
      await poll(async () => (await get('/api/metrics')).codexRestarts >= 1, 'Codex process restart');
      await expectSingleRun(secondId, second);
      assert.equal(probes.length, 2);
    }

    const previousChecks = probes.length;
    await stop();
    await start();
    await Bun.sleep(2500);
    await expectSingleRun(firstId, first);
    await expectSingleRun(changedId, changedModel);
    assert.equal(probes.length, previousChecks);
    console.log('Scheduled work recovered without replay and waited for automatic verification after a model change');
  }, {
    async beforeResponse(payload) {
      const text = payload.input.filter(item => item.role === 'user').at(-1)?.content?.[0]?.text || '';
      inputs.push(text);
      if (!text.startsWith('Reply with OK to verify this connection.')) return;
      probes.push(text);
      if (probes.length === 2) await reconnectProbe.promise;
    },
  });
} finally {
  reconnectProbe.resolve();
  await stop();
  await removeTestDirectory(stateDir);
}
