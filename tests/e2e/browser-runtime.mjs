import { existsSync, mkdirSync, readdirSync, lstatSync, unlinkSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const artifacts = resolve(root, '.artifacts');
mkdirSync(artifacts, { recursive: true });
// Standalone fixtures pass their own URL. Shared tests must opt into a running instance.
const configured = process.env.AI_WORKBENCH_TEST_URL || process.env.CODEX_WEBUI_TEST_URL;
export const testOrigin = configured ? new URL(configured).origin : '';

export function codexTestUrl(origin = testOrigin) {
  if (!origin) throw new Error('Set AI_WORKBENCH_TEST_URL to a disposable instance or run bun run test:desktop');
  return new URL('/codex', origin).href;
}

export function allocateTestPort() {
  return new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close(error => error ? reject(error) : resolve(port));
    });
  });
}

export async function stopTestServer(server) {
  if (server.exitCode === null) {
    if (process.platform === 'win32') {
      await Bun.spawn(['taskkill.exe', '/PID', String(server.pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' }).exited;
    } else server.kill();
  }
  await server.exited;
}

export function launchOptions() {
  const candidates = [
    process.env.PLAYWRIGHT_EXECUTABLE_PATH,
    process.platform === 'win32' && 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    process.platform === 'win32' && 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Microsoft Edge Canary.app/Contents/MacOS/Microsoft Edge Canary',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const executablePath = candidates.find(path => path && existsSync(path));
  return executablePath && existsSync(executablePath)
    ? { headless: true, executablePath }
    : { headless: true };
}

let screenshotDirectory;
export function artifact(name) {
  if (!/^[A-Za-z0-9_.-]+\.png$/.test(name)) throw new Error('Invalid screenshot filename');
  if (!screenshotDirectory) {
    const directory = resolve(artifacts, 'browser-screenshots');
    mkdirSync(directory, {recursive:true});
    if (realpathSync(directory) !== directory || realpathSync(artifacts) !== artifacts)
      throw new Error('Expected local artifact directory');
    // Only expire screenshots from this helper. Keep reports, user files and source snapshots.
    const cutoff = Date.now() - 14 * 86400000;
    for (const entry of readdirSync(directory, {withFileTypes:true})) {
      if (!entry.isFile() || !/^test-[A-Za-z0-9_.-]+\.png$/.test(entry.name)) continue;
      const file = resolve(directory, entry.name);
      try {
        const info = lstatSync(file);
        if (info.isFile() && info.mtimeMs < cutoff) unlinkSync(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    screenshotDirectory = directory;
  }
  return resolve(screenshotDirectory, 'test-' + name);
}

// On Windows the App Server can release the state database just after its parent exits.
export async function removeTestDirectory(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code) || attempt === 15) throw error;
      await Bun.sleep(200);
    }
  }
}

// Keep the CLI in the disposable instance. Background plugin downloads can outlive
// the server and keep Windows test directories locked.
export function fixtureEnvironment(stateDirectory) {
  return {
    ...process.env,
    // Only the fixture children should bypass system proxies for their local model.
    NO_PROXY: [process.env.NO_PROXY, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(','),
    GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
    AI_WORKBENCH_MOCK_CLOUD_LAN_ORIGIN: '',
    AI_WORKBENCH_CODEX_HOME: '', AI_WORKBENCH_PROJECT_DIR: '', AI_WORKBENCH_PROJECT_ROOTS: '',
    AI_WORKBENCH_STATE_DIR: stateDirectory,
    AI_WORKBENCH_ATTACHMENT_DIR: resolve(stateDirectory, 'attachments'),
    AI_WORKBENCH_PUBLIC_ORIGIN: '', AI_WORKBENCH_MOCK_CLOUD: '0', AI_WORKBENCH_PAUSED_BOTS: '', AI_WORKBENCH_WATCH_FRONTEND: '0',
    AI_WORKBENCH_PASSWORD: '', AI_WORKBENCH_ACCESS_TOKEN: '', AI_WORKBENCH_NTFY_TOPIC: '',
    CODEX_WEBUI_PASSWORD: '', CODEX_WEBUI_ACCESS_TOKEN: '', CODEX_WEBUI_NTFY_TOPIC: '',
    CODEX_AUTH_PATH: '', OPENAI_API_KEY: '', CODEX_API_KEY: '',
  };
}
