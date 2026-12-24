import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { createTerminalSession, normalizeTerminalResize, resolveTerminalCwd } from '../../server/terminal/terminal-service.ts';

describe('terminal service', () => {
  test('accepts bounded PTY sizes and rejects malformed resize messages', () => {
    expect(normalizeTerminalResize({ type: 'resize', cols: 120, rows: 32 })).toEqual({ cols: 120, rows: 32 });
    expect(normalizeTerminalResize({ type: 'resize', cols: 0, rows: 32 })).toBeNull();
    expect(normalizeTerminalResize({ type: 'resize', cols: 120, rows: 5000 })).toBeNull();
    expect(normalizeTerminalResize({ type: 'data', cols: 120, rows: 32 })).toBeNull();
  });

  test('keeps terminal cwd inside the same allowed browse roots', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-webui-test-root-')));
    const project = realpathSync(mkdtempSync(join(root, 'project-')));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'codex-webui-test-outside-')));
    try {
      const roots = [root];
      expect(resolveTerminalCwd(project, roots, root)).toBe(project);
      expect(resolveTerminalCwd(outside, roots, root)).toBe(root);
      expect(resolveTerminalCwd(null, roots, root)).toBe(root);
    } finally {
      for (const folder of [root, outside]) rmSync(folder, { recursive: true, force: true });
    }
  });

  test('reports a missing PTY worker runtime without crashing the server', async () => {
    const previous = process.env.AI_WORKBENCH_NODE;
    process.env.AI_WORKBENCH_NODE = '/definitely/missing/codex-webui-node';
    try {
      const result = await new Promise<{ exitCode: number }>(resolve => {
        const session = createTerminalSession({
          cwd: tmpdir(),
          onData: () => {},
          onExit: event => { session.kill(); resolve(event); },
        });
      });
      expect(result.exitCode).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.AI_WORKBENCH_NODE;
      else process.env.AI_WORKBENCH_NODE = previous;
    }
  });
});

test('the PTY worker can resize, return Unicode output and exit cleanly', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'workbench-worker-'));
  const done = Promise.withResolvers<number>();
  let output = '';
  const session = createTerminalSession({
    cwd,
    onData: chunk => { output += chunk; },
    onExit: event => done.resolve(event.exitCode),
  });
  const timer = setTimeout(() => done.reject(new Error('Terminal worker did not finish')), 25000);
  try {
    session.resize(120, 30);
    // The marker cannot be satisfied by echoed shell input.
    session.write(process.platform === 'win32'
      ? "Write-Output ('WB_' + [char]0x4E2D + '_OK'); exit 0\r"
      : "printf 'WB_%s_OK\\n' '中'; exit 0\r");
    expect(await done.promise).toBe(0);
    expect(output).toContain('WB_中_OK');
  } finally {
    clearTimeout(timer);
    session.kill();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
