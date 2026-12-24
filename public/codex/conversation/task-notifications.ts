import { $, state, t, toast } from '../core/runtime.ts';
import { titleOf } from './thread-sidebar.ts';
import type { AgentData } from '../types';

const preferenceKey = 'codex-webui-task-notify';
const notifiedTurnsKey = 'codex-webui-notified-turns';
const notificationDatabase = 'codex-webui-task-notifications';
const resultTitles: Record<string, string> = {
  completed: 'Task completed',
  failed: 'Task execution failed',
  interrupted: 'Task interrupted',
  cancelled: 'Task interrupted',
  canceled: 'Task interrupted',
};

export function mountTaskNotifications(openChat: (threadId: string) => Promise<boolean>) {
  const toggle = document.querySelector<HTMLInputElement>('#settingsTaskNotifyToggle')!;
  const status = $('#settingsTaskNotifyStatus');
  let requesting = false;
  let deliveryUnsupported = false;
  let database: Promise<IDBDatabase> | undefined;

  const supported = () => window.isSecureContext && typeof window.Notification === 'function';
  const enabled = () => supported() && !deliveryUnsupported && Notification.permission === 'granted' &&
    localStorage.getItem(preferenceKey) === 'true';

  function sync() {
    const available = supported() && !deliveryUnsupported;
    const permission = available ? Notification.permission : null;
    toggle.checked = enabled();
    toggle.disabled = requesting || !available || permission === 'denied';
    status.textContent = t(
      requesting ? 'Waiting for notification permission…' :
      !window.isSecureContext ? 'Browser notifications require HTTPS or localhost' :
      !available ? 'Browser notifications are unavailable in this browser' :
      permission === 'denied' ? 'Notifications are blocked. Allow them in your browser settings.' :
      toggle.checked ? 'Notifications enabled on this browser' :
      permission === 'default' ? 'Off. Enable to grant browser permission.' : 'Notifications off',
    );
  }

  async function setEnabled(on: boolean) {
    if (!on) {
      localStorage.setItem(preferenceKey, 'false');
      sync();
      return;
    }
    if (!supported() || deliveryUnsupported) {
      sync();
      return;
    }
    if (Notification.permission === 'default') {
      requesting = true;
      sync();
      try {
        await Notification.requestPermission();
      } catch {
        toast(t('Could not request notification permission'));
      } finally {
        requesting = false;
      }
    }
    localStorage.setItem(preferenceKey, String(Notification.permission === 'granted'));
    sync();
  }

  function recentTurns(): string[] {
    try {
      const entries = JSON.parse(localStorage.getItem(notifiedTurnsKey) || '[]');
      return Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === 'string') : [];
    } catch {
      return [];
    }
  }

  function openDatabase(): Promise<IDBDatabase> {
    if (!database) {
      database = new Promise((resolve, reject) => {
        const request = indexedDB.open(notificationDatabase, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('notifications');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    return database;
  }

  // IndexedDB read/write transactions serialize claims across tabs, including
  // Edge configurations where separate renderers cache localStorage updates.
  async function claimTurn(key: string, deliver: () => boolean) {
    let delivered = false;
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction('notifications', 'readwrite');
        const store = transaction.objectStore('notifications');
        const read = store.get('recent');
        read.onsuccess = () => {
          const recent: string[] = read.result ?? [];
          if (recent.includes(key)) return;
          delivered = deliver();
          if (!delivered) return;
          store.put([...recent.slice(-255), key], 'recent');
        };
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
      });
    } catch {
      // The native notification tag also coalesces notifications if storage is unavailable.
      const recent = recentTurns();
      if (recent.includes(key) || (!delivered && !deliver())) return;
      localStorage.setItem(notifiedTurnsKey, JSON.stringify([...recent.slice(-255), key]));
    }
  }

  function viewingThread(threadId: string) {
    return !document.hidden && document.hasFocus() && state.active?.id === threadId &&
      !$('#settingsDialog').open;
  }

  async function onTurnCompleted(params: AgentData) {
    const threadId = params.threadId;
    const turnId = params.turn?.id;
    const result = Object.hasOwn(resultTitles, params.turn?.status) ? resultTitles[params.turn.status] : undefined;
    if (!enabled() || typeof threadId !== 'string' || !threadId ||
        typeof turnId !== 'string' || !turnId || !result) return;

    // Allow a focused tab displaying this chat to mark the event before background tabs notify.
    if (!viewingThread(threadId)) await new Promise(resolve => setTimeout(resolve, 150));
    const key = JSON.stringify([threadId, turnId]);
    const deliver = () => {
      if (!enabled()) return false;
      if (!viewingThread(threadId)) {
        const thread = state.active?.id === threadId ? state.active : state.threads.find(item => item.id === threadId);
        let notification: Notification;
        try {
          notification = new Notification(t(result), {
            body: thread ? titleOf(thread) : t('Open chat'),
            tag: 'codex-turn-' + key,
          });
        } catch {
          deliveryUnsupported = true;
          sync();
          return false;
        }
        notification.onclick = () => {
          window.focus();
          notification.close();
          void openChat(threadId).then(opened => {
            if (!opened) toast(t('Could not open chat'));
          }).catch(() => toast(t('Could not open chat')));
        };
      }
      return true;
    };
    await claimTurn(key, deliver);
  }

  toggle.addEventListener('change', () => void setEnabled(toggle.checked));
  window.addEventListener('focus', sync);
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('storage', event => {
    if (event.key === preferenceKey || event.key === null) sync();
  });
  if (supported()) {
    void navigator.permissions?.query({ name: 'notifications' }).then(permission => {
      permission.addEventListener('change', sync);
      sync();
    }).catch(() => {});
  }
  sync();
  return { sync, onTurnCompleted };
}
