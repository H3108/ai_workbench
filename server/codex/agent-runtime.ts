import { existsSync, readFileSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { isRecord, type Params } from '../../shared/contracts';
import { openDatabase } from '../operations/database';

const exec = promisify(execFile);
const browserActions = ['navigate', 'observe', 'click', 'type', 'key', 'scroll', 'back', 'forward', 'reload', 'tabs', 'select_tab', 'close'];
const computerActions = ['observe', 'click', 'type', 'key', 'scroll'];
const browserTool = 'workbench_browser';
const computerTool = 'workbench_computer';
const viewport = { width: 1120, height: 800 };
const idleMs = 15 * 60_000;

function executable() {
  const configured = process.env.AI_WORKBENCH_BROWSER_EXECUTABLE;
  if (configured) return existsSync(configured) ? configured : undefined;
  return [chromium.executablePath(),
    Bun.which('chromium'), Bun.which('chromium-browser'), Bun.which('google-chrome'),
    process.platform === 'win32' && 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    process.platform === 'win32' && 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find((path): path is string => typeof path === 'string' && existsSync(path));
}

function spec(name: string, description: string, actions: string[]) {
  return {
    type: 'function', name, description,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { type: 'string', enum: actions }, url: { type: 'string' },
        x: { type: 'number' }, y: { type: 'number' }, text: { type: 'string' },
        key: { type: 'string' }, delta: { type: 'number' }, index: { type: 'integer' },
        selector: { type: 'string' },
      },
    },
  };
}

function string(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.length || value.length > max || value.includes('\0'))
    throw new Error('Invalid tool input');
  return value;
}

function coordinate(value: unknown, max: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= max)
    throw new Error('Invalid screen coordinate');
  return value;
}

function delta(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || Math.abs(value) > 3000)
    throw new Error('Invalid scroll distance');
  return value;
}

function selector(value: unknown) {
  return string(value, 1024);
}

const blockedMetadataHosts = new Set([
  'metadata.google.internal',
  'metadata.google.internal.',
  'instance-data.ec2.internal',
  'instance-data.ec2.internal.',
]);
const blockedMetadataAddresses = new Set([
  '169.254.169.254',
  '168.63.129.16',
  '100.100.100.200',
  '[fd00:ec2::254]',
]);

export function validateBrowserAddress(value: unknown, allowedOrigins: readonly string[] = []) {
  const url = new URL(string(value, 4096));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Only HTTP and HTTPS addresses are supported');
  const host = url.hostname.toLowerCase();
  if (blockedMetadataHosts.has(host) || blockedMetadataAddresses.has(host))
    throw new Error('Cloud metadata addresses are blocked for server safety');
  if (allowedOrigins.length && !allowedOrigins.includes(url.origin))
    throw new Error('This browser origin is not allowed by the server policy');
  return url.href;
}

type Frame = {
  image: string;
  description: string;
  at: number;
  metadata?: Params;
};
type BrowserSession = { context: BrowserContext; page: Page; touched: number; frame?: Frame };

function result(frame: Frame) {
  return { success: true, contentItems: [
    { type: 'inputText', text: frame.description },
    { type: 'inputImage', imageUrl: frame.image },
  ], metadata: frame.metadata };
}

export function toolFailure(message: string) {
  return { success: false, contentItems: [{ type: 'inputText', text: message }] };
}

export function createAgentRuntime({ historyPath, settingsPath }: { historyPath?: string; settingsPath?: string } = {}) {
  const browserPath = executable();
  const parseOrigins = (raw: unknown) => String(raw || '')
    .split(/[;,\s]+/).map(value => value.trim()).filter(Boolean).flatMap(value => {
      try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.pathname.replace(/\/$/, '')
          ? [url.origin] : [];
      } catch { return []; }
    });
  const envSettings = {
    browserEnabled: true,
    computerEnabled: true,
    allowedOrigins: parseOrigins(process.env.AI_WORKBENCH_BROWSER_ALLOWED_ORIGINS),
    maxBrowserSessions: Math.min(8, Math.max(1, Number.parseInt(process.env.AI_WORKBENCH_BROWSER_MAX_SESSIONS || '4', 10) || 4)),
    runtimeTimeoutMs: Math.min(10 * 60_000, Math.max(10_000, Number.parseInt(process.env.AI_WORKBENCH_RUNTIME_TIMEOUT_MS || '90000', 10) || 90_000)),
  };
  let browserEnabled = envSettings.browserEnabled;
  let computerEnabled = envSettings.computerEnabled;
  let allowedOrigins = [...envSettings.allowedOrigins];
  let maxBrowserSessions = envSettings.maxBrowserSessions;
  let runtimeTimeoutMs = envSettings.runtimeTimeoutMs;
  try {
    if (settingsPath) {
      const saved = JSON.parse(readFileSync(settingsPath, 'utf8')) as Partial<typeof envSettings>;
      if (typeof saved.browserEnabled === 'boolean') browserEnabled = saved.browserEnabled;
      if (typeof saved.computerEnabled === 'boolean') computerEnabled = saved.computerEnabled;
      if (Array.isArray(saved.allowedOrigins)) allowedOrigins = parseOrigins(saved.allowedOrigins.join(' '));
      if (typeof saved.maxBrowserSessions === 'number' && Number.isInteger(saved.maxBrowserSessions)) maxBrowserSessions = Math.min(8, Math.max(1, saved.maxBrowserSessions));
      if (typeof saved.runtimeTimeoutMs === 'number' && Number.isInteger(saved.runtimeTimeoutMs)) runtimeTimeoutMs = Math.min(10 * 60_000, Math.max(10_000, saved.runtimeTimeoutMs));
    }
  } catch { /* A missing or malformed optional settings file uses environment defaults. */ }
  const address = (value: unknown) => validateBrowserAddress(value, allowedOrigins);
  const display = process.env.AI_WORKBENCH_COMPUTER_DISPLAY;
  const xdotool = process.platform === 'linux' && display ? Bun.which('xdotool') : null;
  const screenshot = process.platform === 'linux' && display ? Bun.which('import') : null;
  const availability = {
    browser: Boolean(browserPath),
    computer: Boolean(display && xdotool && screenshot && spawnSync(xdotool, ['getdisplaygeometry'], {
      env: { ...process.env, DISPLAY: display }, timeout: 1000, stdio: 'ignore',
    }).status === 0),
  };
  const sessions = new Map<string, BrowserSession>();
  const busy = new Map<string, AbortController>();
  const creating = new Set<string>();
  const desktopFrames = new Map<string, Frame>();
  let operations = 0;
  let failures = 0;
  let cancellations = 0;
  let timeouts = 0;
  const historyDb = historyPath ? openDatabase(historyPath) : null;
  historyDb?.exec(`CREATE TABLE IF NOT EXISTS runtime_operations (
    threadId TEXT NOT NULL,
    requestId INTEGER NOT NULL,
    turnId TEXT,
    kind TEXT NOT NULL,
    tool TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL,
    description TEXT,
    metadata TEXT,
    hasFrame INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL,
    PRIMARY KEY(threadId, requestId)
  )`);
  if (historyDb) {
    try { historyDb.exec('ALTER TABLE runtime_operations ADD COLUMN metadata TEXT'); } catch { /* Existing schema already has metadata. */ }
  }
  let desktopOwner: string | undefined;
  let desktopBusy = false;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let launching: Promise<Awaited<ReturnType<typeof chromium.launch>>> | undefined;
  function toolCatalog() {
    return [
      ...(available(browserTool) ? [spec(browserTool, 'Operate an isolated browser on the AI Workbench server. Navigate to a URL, observe the current page, click visible coordinates or a CSS selector, type into the focused field or a CSS selector, press a key, scroll, navigate history, list/select tabs or close the browser. Each call returns a screenshot when a page exists. Coordinates use the screenshot pixels.', browserActions)] : []),
      ...(available(computerTool) ? [spec(computerTool, 'Operate the configured Linux desktop display on the AI Workbench server. Observe the desktop, click screenshot coordinates, type text, press X11 key chords or scroll vertically. Each call returns the current screenshot.', computerActions)] : []),
    ];
  }

  function owns(tool: unknown) { return tool === browserTool || tool === computerTool; }
  function available(tool: unknown) {
    return tool === browserTool ? availability.browser && browserEnabled : tool === computerTool && availability.computer && computerEnabled;
  }

  async function closeBrowser(threadId: string) {
    const session = sessions.get(threadId);
    sessions.delete(threadId);
    if (session) await session.context.close().catch(() => {});
  }
  async function closeThread(threadId: string) {
    busy.get(threadId)?.abort('thread-closed');
    await closeBrowser(threadId);
    desktopFrames.delete(threadId);
    if (desktopOwner === threadId && !desktopBusy) desktopOwner = undefined;
  }

  async function browserSession(threadId: string, signal: AbortSignal) {
    const current = sessions.get(threadId);
    if (current) { current.touched = Date.now(); return current; }
    if (!browserPath) throw new Error('Browser runtime is unavailable');
    if (sessions.size + creating.size >= maxBrowserSessions) throw new Error('Browser session limit reached. Close an unused browser first.');
    creating.add(threadId);
    try {
      if (!browser?.isConnected()) {
        launching ??= chromium.launch({ executablePath: browserPath, headless: true, timeout: 30_000 }).finally(() => { launching = undefined; });
        browser = await launching;
      }
      signal.throwIfAborted();
      const context = await browser.newContext({ viewport, acceptDownloads: false, serviceWorkers: 'block' });
      try {
        await context.route('**/*', async route => {
          const target = route.request().url();
          if (/^https?:/i.test(target)) {
            try { validateBrowserAddress(target, allowedOrigins); }
            catch { await route.abort('blockedbyclient'); return; }
          }
          await route.continue();
        });
        const page = await context.newPage();
        signal.throwIfAborted();
        page.setDefaultTimeout(15000);
        page.setDefaultNavigationTimeout(25000);
        const session: BrowserSession = { context, page, touched: Date.now() };
        sessions.set(threadId, session);
        return session;
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
    } finally {
      creating.delete(threadId);
    }
  }

  async function browse(threadId: string, args: Params, signal: AbortSignal) {
    if (args.action === 'close') {
      await closeBrowser(threadId);
      return { success: true, contentItems: [{ type: 'inputText', text: 'Browser closed' }] };
    }
    if (args.action === 'navigate') address(args.url);
    const session = await browserSession(threadId, signal);
    signal.throwIfAborted();
    if (session.page.isClosed()) session.page = session.context.pages()[0] ?? await session.context.newPage();
    if (args.action === 'select_tab') session.page = session.context.pages()[coordinate(args.index, session.context.pages().length)]!;
    const page = session.page;
    switch (args.action) {
      case 'navigate': await page.goto(address(args.url), { waitUntil: 'domcontentloaded' }); break;
      case 'click':
        if (args.selector !== undefined) await page.locator(selector(args.selector)).first().click();
        else await page.mouse.click(coordinate(args.x, viewport.width), coordinate(args.y, viewport.height));
        break;
      case 'type':
        if (args.selector !== undefined) await page.locator(selector(args.selector)).first().fill(string(args.text, 12000));
        else await page.keyboard.insertText(string(args.text, 12000));
        break;
      case 'key': await page.keyboard.press(string(args.key, 80)); break;
      case 'scroll': await page.mouse.wheel(0, delta(args.delta)); break;
      case 'back': await page.goBack({ waitUntil: 'domcontentloaded' }); break;
      case 'forward': await page.goForward({ waitUntil: 'domcontentloaded' }); break;
      case 'reload': await page.reload({ waitUntil: 'domcontentloaded' }); break;
    }
    const tabList = session.context.pages().map((tab, index) => ({ index, url: tab.url(), active: tab === page }));
    const tabs = tabList.map(tab => `${tab.index}: ${tab.url}`).join('\n');
    const tree = await page.locator('body').ariaSnapshot({ timeout: 5000 }).catch(() => '');
    const image = await page.screenshot({ type: 'jpeg', quality: 65, animations: 'disabled', timeout: 25000 });
    signal.throwIfAborted();
    session.frame = {
      image: `data:image/jpeg;base64,${image.toString('base64')}`,
      description: `${await page.title()}\n${page.url()}\nTabs:\n${tabs}\n${tree.slice(0, 16000)}`,
      at: Date.now(),
      metadata: { title: await page.title(), url: page.url(), tabs: tabList },
    };
    return result(session.frame);
  }

  async function desktop(threadId: string, args: Params, signal: AbortSignal) {
    if (!display || !xdotool || !screenshot) throw new Error('Desktop runtime is unavailable');
    if (desktopOwner && desktopOwner !== threadId) throw new Error('The desktop is in use by another conversation');
    if (desktopBusy) throw new Error('A desktop action is already running');
    desktopOwner = threadId;
    desktopBusy = true;
    const options = { env: { ...process.env, DISPLAY: display }, timeout: 8000, maxBuffer: 2 * 1024 * 1024, signal };
    const run = (params: string[]) => exec(xdotool, params, options);
    try {
      const geometry = (await run(['getdisplaygeometry'])).stdout.trim().split(/\s+/).map(Number);
      const [width, height] = geometry;
      if (!width || !height) throw new Error('Desktop display is unavailable');
      const windows = await (Bun.which('wmctrl')
        ? exec(Bun.which('wmctrl')!, ['-l'], options).then(result => result.stdout.split(/\r?\n/).filter(Boolean).slice(0, 40))
        : Promise.resolve([] as string[])).catch(() => [] as string[]);
      switch (args.action) {
        case 'click': await run(['mousemove', String(coordinate(args.x, width)), String(coordinate(args.y, height)), 'click', '1']); break;
        case 'type': await run(['type', '--clearmodifiers', '--', string(args.text, 12000)]); break;
        case 'key': {
          const key = string(args.key, 80);
          if (!/^[\w+]+$/.test(key)) throw new Error('Invalid desktop key');
          await run(['key', '--clearmodifiers', key]); break;
        }
        case 'scroll': {
          const amount = delta(args.delta);
          if (amount) await run(['click', '--repeat', String(Math.min(30, Math.ceil(Math.abs(amount) / 100))), amount < 0 ? '4' : '5']);
          break;
        }
      }
      const capture = await exec(screenshot, ['-window', 'root', '-quality', '60', 'jpeg:-'], { ...options, encoding: 'buffer' });
      signal.throwIfAborted();
      const frame = {
        image: `data:image/jpeg;base64,${capture.stdout.toString('base64')}`,
        description: `Desktop, ${width} × ${height}`,
        at: Date.now(),
        metadata: { width, height, windows },
      };
      desktopFrames.set(threadId, frame);
      if (desktopFrames.size > 4) desktopFrames.delete(desktopFrames.keys().next().value!);
      return result(frame);
    } finally {
      desktopBusy = false;
      if (signal.aborted && desktopOwner === threadId) desktopOwner = undefined;
    }
  }

  async function execute(params: Params) {
    const { threadId, tool, arguments: args } = params;
    if (typeof threadId !== 'string' || !isRecord(args) || !owns(tool)) return toolFailure('Invalid runtime tool request');
    if (!available(tool)) return toolFailure('Runtime is unavailable');
    const actions = tool === browserTool ? browserActions : computerActions;
    if (typeof args.action !== 'string' || !actions.includes(args.action)) return toolFailure('Unsupported runtime action');
    if (busy.has(threadId)) return toolFailure('A runtime action is already running');
    operations++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('timeout'), runtimeTimeoutMs);
    busy.set(threadId, controller);
    try {
      const output = await (tool === browserTool ? browse(threadId, args, controller.signal) : desktop(threadId, args, controller.signal));
      if (isRecord(output) && output.success === false) failures++;
      return output;
    } catch (error) {
      const reason = controller.signal.aborted
        ? controller.signal.reason === 'timeout' ? (timeouts++, 'Runtime operation timed out') : (cancellations++, 'Runtime operation cancelled')
        : error instanceof Error ? error.message.slice(0, 1000) : 'Runtime action failed';
      failures++;
      return toolFailure(reason);
    } finally {
      clearTimeout(timer);
      busy.delete(threadId);
    }
  }

  const timer = setInterval(() => {
    for (const [id, session] of sessions) if (!busy.has(id) && Date.now() - session.touched > idleMs) void closeBrowser(id);
  }, 60_000);
  timer.unref();

  function saveHistory(event: Params) {
    if (!historyDb || typeof event.threadId !== 'string' || typeof event.requestId !== 'number') return;
    historyDb.run(`INSERT INTO runtime_operations(threadId,requestId,turnId,kind,tool,action,status,description,metadata,hasFrame,at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(threadId,requestId) DO UPDATE SET
      turnId=excluded.turnId,kind=excluded.kind,tool=excluded.tool,action=excluded.action,status=excluded.status,
      description=excluded.description,metadata=excluded.metadata,hasFrame=excluded.hasFrame,at=excluded.at`, [
      event.threadId, event.requestId, typeof event.turnId === 'string' ? event.turnId : null,
      typeof event.kind === 'string' ? event.kind : 'browser', typeof event.tool === 'string' ? event.tool : '',
      typeof event.action === 'string' ? event.action : '', typeof event.status === 'string' ? event.status : '',
      typeof event.description === 'string' ? event.description.slice(0, 4000) : null,
      isRecord(event.metadata) ? JSON.stringify(event.metadata).slice(0, 8000) : null,
      event.hasFrame === true ? 1 : 0, typeof event.at === 'number' ? event.at : Date.now(),
    ]);
    historyDb.run(`DELETE FROM runtime_operations WHERE threadId=? AND requestId IN (
      SELECT requestId FROM runtime_operations WHERE threadId=? ORDER BY at DESC LIMIT -1 OFFSET 50
    )`, [event.threadId, event.threadId]);
  }

  function readHistory(threadId: string) {
    if (!historyDb) return [];
    const rows = historyDb.query<Params, [string]>(`SELECT threadId,requestId,turnId,kind,tool,action,status,description,metadata,hasFrame,at
      FROM runtime_operations WHERE threadId=? ORDER BY at ASC`).all(threadId);
    return rows.map(row => ({
      ...row,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : undefined,
      hasFrame: row.hasFrame === 1,
    }));
  }

  function settings() {
    return {
      browserEnabled, computerEnabled, allowedOrigins: [...allowedOrigins], maxBrowserSessions,
      runtimeTimeoutMs, availability,
    };
  }

  async function updateSettings(input: Params) {
    const maxSessions = input.maxBrowserSessions;
    const timeout = input.runtimeTimeoutMs;
    if (input.browserEnabled !== undefined && typeof input.browserEnabled !== 'boolean') throw new Error('Invalid Browser Agent setting');
    if (input.computerEnabled !== undefined && typeof input.computerEnabled !== 'boolean') throw new Error('Invalid Computer Use setting');
    if (input.allowedOrigins !== undefined && (!Array.isArray(input.allowedOrigins) || input.allowedOrigins.some(value => typeof value !== 'string'))) throw new Error('Invalid browser origin list');
    if (maxSessions !== undefined && (typeof maxSessions !== 'number' || !Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 8)) throw new Error('Browser sessions must be between 1 and 8');
    if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 10_000 || timeout > 600_000)) throw new Error('Runtime timeout must be between 10 and 600 seconds');
    if (input.browserEnabled !== undefined) browserEnabled = input.browserEnabled;
    if (input.computerEnabled !== undefined) computerEnabled = input.computerEnabled;
    if (input.allowedOrigins !== undefined) {
      const parsed = input.allowedOrigins.flatMap(value => parseOrigins(value));
      if (parsed.length !== input.allowedOrigins.length) throw new Error('Enter complete HTTP or HTTPS origins');
      allowedOrigins = parsed;
    }
    if (typeof maxSessions === 'number') maxBrowserSessions = maxSessions;
    if (typeof timeout === 'number') runtimeTimeoutMs = timeout;
    if (settingsPath) await Bun.write(settingsPath, JSON.stringify({ browserEnabled, computerEnabled, allowedOrigins, maxBrowserSessions, runtimeTimeoutMs }));
    return settings();
  }

  return {
    get tools() { return toolCatalog(); },
    availability, owns, available, execute, closeThread,
    cancel(threadId: string) {
      const controller = busy.get(threadId);
      if (!controller) return false;
      controller.abort('cancelled');
      return true;
    },
    frame(threadId: string, kind: unknown) { return kind === 'computer' ? desktopFrames.get(threadId) : sessions.get(threadId)?.frame; },
    releaseDesktop(threadId: string) { if (desktopOwner === threadId && !desktopBusy) desktopOwner = undefined; },
    async reset() {
      for (const controller of busy.values()) controller.abort();
      for (const id of sessions.keys()) await closeThread(id);
      desktopOwner = undefined;
      desktopFrames.clear();
      if (launching) await launching.catch(() => {});
      await browser?.close().catch(() => {});
      browser = undefined;
    },
    saveHistory,
    readHistory,
    settings,
    updateSettings,
    metrics() {
      return {
        runtimeBrowserAvailable: availability.browser && browserEnabled,
        runtimeComputerAvailable: availability.computer && computerEnabled,
        runtimeBrowserSessions: sessions.size,
        runtimeBrowserMaxSessions: maxBrowserSessions,
        runtimeBusyOperations: busy.size,
        runtimeDesktopBusy: desktopBusy,
        runtimeOperations: operations,
        runtimeFailures: failures,
        runtimeCancellations: cancellations,
        runtimeTimeouts: timeouts,
        runtimeAllowedOrigins: allowedOrigins.length,
        runtimeTimeoutMs,
      };
    },
    close() { clearInterval(timer); return this.reset().finally(() => historyDb?.close()); },
  };
}
