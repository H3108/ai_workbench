import { waitForAppServer } from '../support/app-server.ts';
import assert from 'node:assert/strict';
import { createIm } from '../../server/im/service.ts';
import { feishuMessage } from '../../server/im/providers/feishu.ts';
import { createCodexTaskRunner } from '../../server/codex/task-runner.ts';

import { mkdtemp, readdir } from 'node:fs/promises';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { allocateTestPort, fixtureEnvironment, removeTestDirectory, root } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

const port = await allocateTestPort();
const origin = 'http://127.0.0.1:' + port;
const directory = await mkdtemp(join(tmpdir(), 'workbench-desktop-'));
const env = {
  ...fixtureEnvironment(directory), HOST: '127.0.0.1', PORT: String(port), AI_WORKBENCH_TEST_URL: origin,
  AI_WORKBENCH_CODEX_HOME: join(directory, 'codex'),
  AI_WORKBENCH_PROJECT_DIR: '', AI_WORKBENCH_PROJECT_ROOTS: '',
  AI_WORKBENCH_PUBLIC_ORIGIN: '', AI_WORKBENCH_MOCK_CLOUD: '0', AI_WORKBENCH_WATCH_FRONTEND: '0',
  AI_WORKBENCH_PASSWORD: '', AI_WORKBENCH_ACCESS_TOKEN: '', AI_WORKBENCH_NTFY_TOPIC: '',
};
const entry = Bun.argv.includes('--built') ? 'dist/server.js' : 'server/index.ts';
const server = Bun.spawn([process.execPath, entry], { cwd: root, env, stdout: 'ignore', stderr: 'pipe' });
const errors = new Response(server.stderr).text();
try {
  await waitForAppServer(server, origin);
  await verifyFixtureModel(origin, async () => {
    let requestId = 0, starts = 0;
    const { defaultCwd: project } = await fetch(origin + '/api/config').then(response => response.json());
    assert.equal(project, '');
    assert.equal((await fetch(origin + '/api/workbench/status').then(response => response.json())).project, null);
    assert.deepEqual(await readdir(join(directory, 'projects')), []);
    assert.deepEqual((await fetch(origin + '/api/tasks').then(response => response.json())).projects, []);
    const serverIm = await fetch(origin + '/api/im').then(response => response.json());
    assert.equal(serverIm.project, null);
    assert.deepEqual(serverIm.projects, []);
    const runnerForProject = cwd => createCodexTaskRunner(async (method, params) => {
      if (method === 'turn/start') starts++;
      const response = await fetch(origin + '/api/rpc', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: ++requestId, method, params }),
      });
      const data = await response.json();
      assert.ok(response.ok && !data.error, method);
      return data.result;
    }, cwd, () => true, { permission: 'read-only', model: '' });
    let receive;
    const replies = [];
    let clock = Date.now();
    const standaloneRoot = join(directory, 'standalone');
    const settings = {
      directory: join(directory, 'test-inbox'), project, runner: runnerForProject(project), runnerForProject, publicOrigin: null,
      listProjects: async () => [],
      standalone: {
        create: () => {
          mkdirSync(standaloneRoot, { recursive: true });
          return mkdtempSync(join(standaloneRoot, 'chat-'));
        },
        allowed: cwd => cwd.startsWith(join(standaloneRoot, 'chat-')),
      },
      autoStart: false, now: () => clock,
      adapters: {
        feishu: async (_bot, callback) => {
          receive = callback;
          return {
            ready: () => true, close() {},
            async send(destination, text) { replies.push({ chat: destination.chatId, text }); },
          };
        },
      },
    };
    let im = createIm(settings);
    async function until(check, step) {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        clock += 3000;
        await im.tick();
        if (check()) return;
        await Bun.sleep(100);
      }
      assert.fail(step + ' timed out, status=' + im.snapshot().tasks[0]?.status);
    }
    function send(id, text) {
      const message = feishuMessage({
        sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
        message: { chat_type: 'p2p', chat_id: 'private', message_type: 'text',
          message_id: id, content: JSON.stringify({ text }) },
      }, 'bot');
      assert.ok(message);
      receive(message);
    }
    try {
      im.configure('feishu', { appId: 'fixture-app', secret: 'fixture-secret' });
      await until(() => !!receive, 'connect');
      send('pair', im.pairing('feishu').command);
      assert.ok(im.snapshot().bots.find(bot => bot.platform === 'feishu').ownerBound);
      send('one', 'Only reply OK');
      send('one', 'Only reply OK');
      await until(() => replies.some(r => r.text.includes('已完成') && r.text.includes('OK')), 'completion');
      assert.equal(starts, 1);
      assert.equal(im.snapshot().tasks.length, 1);
      const first = im.snapshot().tasks[0];
      assert.equal(first.projectless, true);
      assert.ok(first.cwd.startsWith(join(standaloneRoot, 'chat-')));
      im.close();
      receive = undefined;
      im = createIm(settings);
      await until(() => !!receive, 'reconnect');
      assert.equal(im.snapshot().tasks[0].cwd, first.cwd);
      assert.deepEqual(await readdir(join(directory, 'projects')), []);
      const count = replies.length;
      send('query', '查看 #1');
      await until(() => replies.length > count, 'query');
      assert.ok(replies.at(-1).text.includes('已完成'));
      assert.ok(replies.every(r => r.chat === 'private'));
      assert.equal(starts, 1);
      const firstThread = im.snapshot().tasks[0].threadId;
      send('follow-up', '继续 #1 Only reply OK');
      await until(() => im.snapshot().tasks.find(task => task.id === 2)?.status === '已完成', 'follow-up');
      assert.equal(im.snapshot().tasks[0].threadId, firstThread);
      assert.equal(starts, 2);
      im.close();
      receive = undefined;
      im = createIm(settings);
      await until(() => !!receive, 'reconnect after follow-up');
      assert.deepEqual(im.snapshot().conversations.map(chat => [chat.id, chat.turnCount, chat.threadId]), [[1, 2, firstThread]]);
      assert.equal(im.snapshot().tasks[0].cwd, first.cwd);
      console.log('Empty project list, independent Feishu chat, restart, CLI, duplicate suppression, final reply and continuation passed');
    } finally {
      im.close();
    }
  });
} finally {
  if (server.exitCode === null) {
    if (process.platform === 'win32') {
      await Bun.spawn(['taskkill.exe', '/PID', String(server.pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' }).exited;
    } else server.kill();
  }
  await server.exited;
  const output = await errors;
  if (output && !output.includes('workbench-fixture-model')) console.error(output.slice(-2000));
  await removeTestDirectory(directory);
}
