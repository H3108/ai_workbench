import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureEnvironment, removeTestDirectory, root } from './browser-runtime.mjs';

const state = await mkdtemp(join(tmpdir(), 'workbench-password-setup-'));
try {
  const child = Bun.spawn([process.execPath, 'server/index.ts'], {
    cwd: root,
    env: { ...fixtureEnvironment(state), HOST: '0.0.0.0', PORT: '0', CODEX_WEBUI_AUTH_STORE: join(state, 'auth.json') },
    stdout: 'ignore', stderr: 'pipe',
  });
  const error = await new Response(child.stderr).text();
  assert.notEqual(await child.exited, 0);
  assert.match(error, /Set AI_WORKBENCH_PASSWORD to at least 12 characters/);
  console.log('A LAN instance requires credentials before startup');
} finally {
  await removeTestDirectory(state);
}
