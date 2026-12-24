import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateBrowserAddress } from '../../server/codex/agent-runtime';
import { createAgentRuntime } from '../../server/codex/agent-runtime';

test('agent browser address validation keeps web and local development URLs usable', () => {
  expect(validateBrowserAddress('https://example.com/path?q=1')).toBe('https://example.com/path?q=1');
  expect(validateBrowserAddress('http://127.0.0.1:7878/codex')).toBe('http://127.0.0.1:7878/codex');
});

test('agent browser address validation blocks cloud metadata endpoints and unsafe schemes', () => {
  for (const address of [
    'http://169.254.169.254/latest/meta-data',
    'http://2852039166/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1',
    'http://168.63.129.16/metadata/instance',
    'http://100.100.100.200/latest/meta-data',
    'http://[fd00:ec2::254]/latest/meta-data',
  ]) expect(() => validateBrowserAddress(address)).toThrow('Cloud metadata addresses are blocked');
  expect(() => validateBrowserAddress('file:///etc/passwd')).toThrow('Only HTTP and HTTPS addresses are supported');
  expect(() => validateBrowserAddress('https://user:pass@example.com')).toThrow('Only HTTP and HTTPS addresses are supported');
});

test('agent browser address validation applies an explicit origin allowlist', () => {
  expect(validateBrowserAddress('https://allowed.example/path', ['https://allowed.example'])).toContain('https://allowed.example/path');
  expect(() => validateBrowserAddress('https://other.example', ['https://allowed.example']))
    .toThrow('origin is not allowed');
});

test('agent runtime keeps bounded operation metadata across runtime instances', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-runtime-history-'));
  const path = join(directory, 'runtime.sqlite');
  try {
    const first = createAgentRuntime({ historyPath: path });
    first.saveHistory({ threadId: 'thread-1', requestId: 4, turnId: 'turn-1', kind: 'browser', tool: 'workbench_browser', action: 'navigate', status: 'completed', hasFrame: true, at: 100 });
    await first.close();
    const second = createAgentRuntime({ historyPath: path });
    expect(second.readHistory('thread-1')).toMatchObject([{ requestId: 4, status: 'completed', hasFrame: true }]);
    await second.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('agent runtime policy changes persist and update advertised tools', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-runtime-settings-'));
  try {
    const runtime = createAgentRuntime({ settingsPath: join(directory, 'runtime-settings.json') });
    const saved = await runtime.updateSettings({ browserEnabled: false, allowedOrigins: ['https://allowed.example'], maxBrowserSessions: 2, runtimeTimeoutMs: 60000 });
    expect(saved.browserEnabled).toBe(false);
    expect(saved.allowedOrigins).toEqual(['https://allowed.example']);
    expect(runtime.tools.some(tool => tool.name === 'workbench_browser')).toBe(false);
    await runtime.close();
    const restored = createAgentRuntime({ settingsPath: join(directory, 'runtime-settings.json') });
    expect(restored.settings()).toMatchObject({ browserEnabled: false, maxBrowserSessions: 2, runtimeTimeoutMs: 60000 });
    await restored.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
