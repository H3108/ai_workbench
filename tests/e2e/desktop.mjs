import { runScenarios, withDesktopFixture } from './desktop-fixture.mjs';
import { checkProjectModes } from './project-modes.e2e.mjs';
import { root } from './browser-runtime.mjs';

// HTML and CSS are read from source even when the server loads JS from dist.
if (Bun.argv.includes('--built')) {
  const build = Bun.spawn([process.execPath, 'scripts/build.ts'], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
  if (await build.exited !== 0) throw new Error('Desktop fixture build failed');
}

const scenarios = [
  'browser-smoke.mjs',
  'workbench-ui.e2e.mjs',
  'daily-workflow.e2e.mjs',
  'thread-tabs.e2e.mjs',
  'chrome-layout.e2e.mjs',
  'desktop-shell.e2e.mjs',
  'responsive-panels.e2e.mjs',
  'theme-colors.e2e.mjs',
  'conversation-native.e2e.mjs',
  'approval-recovery.e2e.mjs',
  'image-viewer.e2e.mjs',
  'sidebar-projects.e2e.mjs',
  'ws-sse-fallback.e2e.mjs',
  'composer-autocomplete.e2e.mjs',
];

await withDesktopFixture(true, ({ env }) => runScenarios(env, scenarios));
await checkProjectModes();
