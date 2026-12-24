declare const WORKBENCH_PREBUILT: boolean;
import { readFileSync, chmodSync, realpathSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workbenchEnv } from '../workbench/environment';

const require = createRequire(import.meta.url);
const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

export function normalizeTerminalResize(message: { type?: unknown; cols?: unknown; rows?: unknown } | null) {
  if (!message || message.type !== 'resize') return null;
  const cols = Number(message.cols);
  const rows = Number(message.rows);
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 20 || cols > 500 || rows < 5 || rows > 200) return null;
  return { cols, rows };
}

export function resolveTerminalCwd(requested: unknown, allowedRoots: string[], fallback: string) {
  let canonicalFallback;
  try { canonicalFallback = realpathSync(resolve(fallback)); }
  catch { canonicalFallback = resolve(fallback); }
  if (typeof requested !== 'string' || !requested.trim()) return canonicalFallback;
  try {
    const candidate = realpathSync(resolve(requested));
    if (!statSync(candidate).isDirectory()) return canonicalFallback;
    const roots = allowedRoots.map(root => realpathSync(resolve(root)));
    return roots.some(root => inside(candidate, root)) ? candidate : canonicalFallback;
  } catch { return canonicalFallback; }
}

function ensureNodePtySpawnHelper() {
  if (process.platform === 'win32') return;
  const entry = require.resolve('node-pty');
  const packageRoot = resolve(dirname(entry), '..');
  const helper = join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
  try { chmodSync(helper, 0o755); }
  catch { /* Source builds use build/Release and already carry executable permissions. */ }
}

export type TerminalExit = { exitCode: number; signal: NodeJS.Signals | null; error: Error | null };

// Only pass environment needed by a login shell. Service secrets must stay in the parent.
const shellVariables = new Set([
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TERM', 'COLORTERM', 'LANG', 'LANGUAGE', 'TZ',
  'TMP', 'TEMP', 'TMPDIR', 'USERPROFILE', 'USERNAME', 'SYSTEMROOT', 'WINDIR', 'HOMEDRIVE',
  'HOMEPATH', 'COMSPEC', 'SYSTEMDRIVE', 'PATHEXT', 'PSMODULEPATH', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'PROGRAMW6432',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'LC_ALL', 'LC_CTYPE',
  'LC_MESSAGES', 'LC_TIME', 'LC_COLLATE', 'LC_NUMERIC', 'LC_MONETARY',
]);

export function terminalEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([name]) => shellVariables.has(name.toUpperCase())));
}

export function createTerminalSession({ cwd, cols = 100, rows = 24, onData, onExit }: {
  cwd: string; cols?: number; rows?: number;
  onData: (data: string) => void;
  onExit: (event: TerminalExit) => void;
}) {
  ensureNodePtySpawnHelper();
  const worker = fileURLToPath(new URL('./terminal-worker.js', import.meta.url));
  const args = [cwd, String(cols), String(rows)];
  // The source server transpiles the worker for Node versions without TS support.
  if (typeof WORKBENCH_PREBUILT !== 'undefined' && WORKBENCH_PREBUILT) args.unshift(worker);
  else {
    const source = fileURLToPath(new URL('./terminal-worker.ts', import.meta.url));
    const code = new Bun.Transpiler({ loader: 'ts', target: 'node' }).transformSync(readFileSync(source, 'utf8'));
    args.unshift('--input-type=module', '--eval', code, source);
  }
  let session;
  let finished = false;
  const finish = (exitCode: number, signal: NodeJS.Signals | null = null, error: Error | null = null) => {
    if (finished) return;
    finished = true;
    if (error) onData(`\r\n[Terminal failed: ${error.message}]\r\n`);
    onExit({ exitCode, signal, error });
  };
  try {
    session = spawn(workbenchEnv('NODE') || 'node', args, {
      cwd: dirname(worker),
      env: terminalEnvironment(process.env),
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
  } catch (error) {
    queueMicrotask(() => finish(1, null, error instanceof Error ? error : new Error(String(error))));
    return { pid: undefined, write: () => false, resize: () => false, kill: () => {} };
  }
  session.stdout!.setEncoding('utf8');
  session.stderr!.setEncoding('utf8');
  session.stdout!.on('data', onData);
  session.stderr!.on('data', onData);
  session.on('error', error => finish(1, null, error instanceof Error ? error : new Error(String(error))));
  session.on('exit', (exitCode, signal) => finish(exitCode ?? 0, signal));
  return {
    pid: session.pid,
    write: (data: string) => session.stdin!.write(data),
    resize: (nextCols: number, nextRows: number) => session.send?.({ type: 'resize', cols: nextCols, rows: nextRows }),
    kill: () => {
      try { session.stdin!.end(); } catch { /* Session already exited. */ }
      try { session.kill(); } catch { /* Session already exited. */ }
    },
  };
}
