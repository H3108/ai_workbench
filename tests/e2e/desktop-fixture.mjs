import { waitForAppServer } from '../support/app-server.ts';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { allocateTestPort, fixtureEnvironment, removeTestDirectory, root, stopTestServer } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

export async function withDesktopFixture(fixed, run) {
  const port = await allocateTestPort();
  const origin = 'http://127.0.0.1:' + port;
  const directory = await mkdtemp(join(tmpdir(), 'workbench-desktop-'));
  const project = join(directory, 'project');
  try {
    await mkdir(project);
    await writeFile(join(project, 'package.json'), '{}');
    const env = {
      ...fixtureEnvironment(directory), HOST: '127.0.0.1', PORT: String(port), AI_WORKBENCH_TEST_URL: origin,
      AI_WORKBENCH_CODEX_HOME: join(directory, 'codex'),
      AI_WORKBENCH_PROJECT_DIR: fixed ? project : '', AI_WORKBENCH_PROJECT_ROOTS: fixed ? '' : project,
    };
    const entry = Bun.argv.includes('--built') ? 'dist/server.js' : 'server/index.ts';
    const server = Bun.spawn([process.execPath, entry], { cwd: root, env, stdout: 'ignore', stderr: 'pipe' });
    const errors = new Response(server.stderr).text();
    try {
      await waitForAppServer(server, origin);
      await verifyFixtureModel(origin, () => run({ origin, env, project }));
    } finally {
      await stopTestServer(server);
      const output = await errors;
      if (output && !output.includes('workbench-fixture-model')) console.error(output.slice(-2000));
    }
  } finally {
    await removeTestDirectory(directory);
  }
}

export async function runScenarios(env, scenarios) {
  const failed = [];
  for (const scenario of scenarios) {
    console.log('Running', scenario);
    const child = Bun.spawn([process.execPath, join(import.meta.dir, scenario)], {
      cwd: root, env, stdout: 'inherit', stderr: 'inherit',
    });
    const deadline = setTimeout(() => {
      console.error('Desktop scenario exceeded 120 seconds:', scenario);
      void stopTestServer(child);
    }, 120_000);
    const code = await child.exited.finally(() => clearTimeout(deadline));
    if (code !== 0) {
      failed.push(scenario);
      console.error('Failed', scenario);
    }
  }
  if (failed.length) throw new Error('Failed desktop scenarios: ' + failed.join(', '));
}
