interface ConfirmationOptions {
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export async function confirmDialog(message: string, {
  title = '确认操作',
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = true,
}: ConfirmationOptions = {}): Promise<boolean> {
  if (document.querySelector('.app-confirmation[open]')) return false;
  const previousFocus = document.activeElement;
  const fallbackId = previousFocus?.closest('details, article')?.querySelector('summary, h3[tabindex="-1"]')?.id;
  const dialog = document.createElement('dialog');
  dialog.className = 'app-confirmation';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'app-confirmation-title');
  dialog.setAttribute('aria-describedby', 'app-confirmation-message');

  const form = document.createElement('form');
  form.method = 'dialog';
  const heading = document.createElement('h2');
  heading.id = 'app-confirmation-title';
  heading.textContent = title;
  const description = document.createElement('p');
  description.id = 'app-confirmation-message';
  description.textContent = message;
  const actions = document.createElement('div');
  actions.className = 'app-confirmation-actions';
  const cancel = document.createElement('button');
  cancel.type = 'submit';
  cancel.value = 'cancel';
  cancel.autofocus = true;
  cancel.textContent = cancelLabel;
  const confirm = document.createElement('button');
  confirm.type = 'submit';
  confirm.value = 'confirm';
  confirm.className = danger ? 'app-confirmation-primary danger' : 'app-confirmation-primary';
  confirm.textContent = confirmLabel;
  actions.append(cancel, confirm);
  form.append(heading, description, actions);
  dialog.append(form);
  document.body.append(dialog);

  try {
    return await new Promise<boolean>(resolve => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
      dialog.showModal();
      cancel.focus();
    });
  } finally {
    dialog.remove();
    if (previousFocus instanceof HTMLElement) {
      const target = previousFocus.isConnected ? previousFocus : document.getElementById(previousFocus.id);
      if (target && !target.matches(':disabled')) target.focus({ preventScroll: true });
      else if (fallbackId) document.getElementById(fallbackId)?.focus({ preventScroll: true });
    }
  }
}
