export function safeAccountDestination(destination: string | null) {
  if (
    typeof destination !== 'string' ||
    !destination.startsWith('/') ||
    destination.startsWith('//') ||
    destination.includes('\\')
  )
    return '/';
  const { pathname, searchParams } = new URL(destination, 'http://localhost');
  const provider = searchParams.get('provider');
  const thread = searchParams.get('thread');
  if (pathname === '/codex' && thread && /^[\w-]{1,128}$/.test(thread))
    return `/codex?thread=${encodeURIComponent(thread)}`;
  if (pathname === '/accounts' && ['feishu', 'dingtalk'].includes(provider || ''))
    return `/accounts?provider=${provider}`;
  if (pathname === '/tasks' && searchParams.get('source') === 'im')
    return searchParams.get('range') === 'all' ? '/tasks?source=im&range=all' : '/tasks?source=im';
  if (
    ['/', '/accounts', '/setup', '/diagnostics', '/codex', '/automation', '/monitoring', '/tasks'].includes(pathname) ||
    /^\/settings(?:\/[\w-]+)?\/?$/.test(pathname)
  )
    return pathname;
  return '/';
}

export function loginPageUrl(destination: string | null) {
  const next = safeAccountDestination(destination);
  return next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`;
}

const logoutEvent = 'workbench.session-ended';

export function announceLogout() {
  try {
    localStorage.setItem(logoutEvent, String(Date.now()));
  } catch { /* Storage is optional. The server has already revoked the session. */ }
}

export function watchLogout() {
  window.addEventListener('storage', event => {
    if (event.key === logoutEvent && event.newValue)
      location.replace(loginPageUrl(location.pathname + location.search));
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
}
