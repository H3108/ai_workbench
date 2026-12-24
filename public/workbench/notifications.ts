type Tone = 'good' | 'bad' | 'info';

let toast: HTMLElement;
let message: HTMLElement;
let icon: HTMLElement;
let timer: ReturnType<typeof setTimeout>;
let duration = 3000;

function dismiss() {
  clearTimeout(timer);
  if (toast.matches(':popover-open')) toast.hidePopover();
}

function scheduleDismiss() {
  clearTimeout(timer);
  timer = setTimeout(dismiss, duration);
}

function createToast() {
  toast = document.createElement('div');
  toast.className = 'workbench-toast';
  toast.setAttribute('popover', 'manual');
  icon = document.createElement('span');
  icon.className = 'workbench-toast-icon';
  icon.setAttribute('aria-hidden', 'true');
  message = document.createElement('p');
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'workbench-toast-close';
  close.setAttribute('aria-label', '关闭通知');
  close.textContent = '×';
  close.onclick = dismiss;
  toast.append(icon, message, close);
  toast.addEventListener('pointerenter', () => clearTimeout(timer));
  toast.addEventListener('pointerleave', scheduleDismiss);
  toast.addEventListener('focusin', () => clearTimeout(timer));
  toast.addEventListener('focusout', scheduleDismiss);
}

export function notify(messageText: string, tone: Tone = 'good') {
  if (!messageText) return;
  if (!toast) createToast();
  dismiss();
  const root = document.querySelector<HTMLElement>('#development-workbench-mvp')!;
  // A modal makes the rest of the document inert. Keep notifications in its active top layer.
  const dialog = root.querySelector<HTMLDialogElement>('dialog:modal');
  (dialog ?? root).append(toast);
  if (dialog) {
    dialog.addEventListener('close', () => {
      if (toast.parentElement === dialog) dismiss();
    }, { once: true });
  }
  icon.dataset.tone = tone;
  icon.textContent = tone === 'good' ? '✓' : tone === 'bad' ? '!' : 'i';
  message.setAttribute('role', tone === 'bad' ? 'alert' : 'status');
  message.textContent = '';
  toast.showPopover();
  message.textContent = messageText;
  duration = tone === 'bad' ? 8000 : 3000;
  scheduleDismiss();
}
