import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createWebAssets, validateAssets } from '../../server/web/assets';

const root = resolve(import.meta.dir, '../..');

test('the asset manifest preserves page URLs and keeps bundled source private', async () => {
  validateAssets(resolve(root, 'public'));
  const assets = await createWebAssets(root, true);
  expect(assets.workbench('/workbench.html')?.toString()).toContain('/workbench.js');
  expect(assets.workbench('/workbench.html')?.toString()).not.toContain('id="web-login"');
  expect(assets.workbench('/account-settings.js')).toBeNull();
  expect(assets.workbench('/login.html')?.toString()).toContain('/login.js');
  expect(assets.login('/index.html')?.toString()).toContain('/auth-bootstrap.js');
  expect(assets.login('/app.bundle.js')).toBeNull();
  expect(assets.workbench('/app.bundle.js')).toBeNull();
  for (const path of ['/codex/app.js', '/app.js', '/../server/index.ts', '/%2e%2e/.env', '/%ZZ']) {
    expect(assets.read(path)).toBeNull();
  }
});

for (const watch of [true, false]) {
  test(`standalone browser scripts keep their public URLs in ${watch ? 'watch' : 'snapshot'} mode`, async () => {
    const assets = await createWebAssets(root, watch);
    expect(assets.workbench('/workbench-shell.css')).toEqual(
      Buffer.concat(['/design-tokens.css', '/workbench.css', '/operations.css'].map(url => assets.workbench(url)!)),
    );
    const js = new Bun.Transpiler({ loader: 'js', target: 'browser' });
    const scripts = new Set(['/login.js', '/workbench.js', '/auth-bootstrap.js', '/i18n.js']);
    if (!watch) {
      expect(js.scan(assets.workbench('/workbench.js')!.toString('utf8')).imports).toHaveLength(0);
      // Legacy pages and clients can still load every public module independently.
      scripts.add('/login-settings.js');
      scripts.add('/automation.js');
    }
    for (const path of scripts) {
      const body = assets.workbench(path) ?? assets.login(path);
      expect(body?.length, `Missing public script: ${path}`).toBeGreaterThan(0);
      expect(assets.read(path.replace(/\.js$/, '.ts'))).toBeNull();
      for (const entry of js.scan(body!.toString('utf8')).imports) {
        const url = new URL(entry.path, 'https://fixture.invalid' + path);
        if (url.pathname === '/app.bundle.js') continue;
        expect(url.pathname.endsWith('.js')).toBe(true);
        scripts.add(url.pathname);
      }
    }
    expect(scripts.has('/account-access.js')).toBe(true);
    expect(scripts.has('/clipboard.js')).toBe(true);
    expect(scripts.has('/common/errors.js')).toBe(true);
    expect(scripts.has('/common/i18n/zh-cn.js')).toBe(true);
    expect(scripts.has('/common/i18n/dom.js')).toBe(true);
    expect(assets.read('/errors.js')).toEqual(assets.read('/common/errors.js'));
    expect(assets.read('/i18n.js')).toEqual(assets.read('/common/i18n.js'));
    expect(assets.read('/codex/app.ts')).toBeNull();
  });
}

test('stylesheet modules are served in order through one public path', async () => {
  const assets = await createWebAssets(root, true);
  const css = assets.login('/style.css')!.toString();
  const codexHtml = assets.login('/index.html')!.toString();
  expect(codexHtml).not.toContain('href="/design-tokens.css"');
  expect(css).toContain('--font-ui: -apple-system');
  expect(css).toContain('.app-confirmation {');
  expect(css).toContain('.app-field-error {');
  expect(css).not.toContain('--wb-brand');
  expect(css.indexOf('conversation timeline')).toBeGreaterThan(0);
  expect(css.indexOf('Composer permission surface')).toBeGreaterThan(css.indexOf('conversation timeline'));
  expect(css).not.toContain('@import "styles/');
  expect(assets.read('/styles/base.css')).toBeNull();
});
