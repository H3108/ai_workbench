export const root = document.querySelector<HTMLElement>('#development-workbench-mvp')!;
type Control<S extends string> = S extends
  '[data-view="device-url"]' | '[data-view="login-page"]' | 'a' | '[data-view="desktop-guide"]'
  ? HTMLElementTagNameMap['a']
  : S extends
        | '[data-view="save-api-key"]'
        | '[data-view="setup-error"]'
        | '[data-action="refresh-diagnostics"]'
        | '[data-action="show-api-key"]'
        | '[data-action="show-custom-api"]'
        | '[data-action="hide-api-key"]'
        | '[data-action="next"]'
        | '[data-action="start"]'
        | '[data-action="open-diagnostics-codex"]'
        | '[data-action="close-desktop"]'
        | '[data-action="open-codex"]'
        | 'button'
        | '[data-action="retry-status"]'
        | '[data-action="verify-diagnostics"]'
        | '[data-action="authorize"]'
        | '[data-action="verify-setup"]'
        | '[data-action="test-custom-api"]'
        | '[data-view="session-logout"]'
        | '[data-view="diagnostic-setup"]'
        | '[data-action="cancel-auth"]'
    ? HTMLElementTagNameMap['button']
    : S extends '#openai-api-key-form' | 'form' | '[data-view="api-key-form"]'
      ? HTMLElementTagNameMap['form']
      : S extends
            | 'input'
            | '#dev-desktop-port'
            | '#custom-api-manual-model'
            | '#dev-desktop-host'
            | '#openai-api-key'
            | '#custom-api-url'
        ? HTMLElementTagNameMap['input']
        : S extends '[data-view="api-key-label"]' | 'label'
          ? HTMLElementTagNameMap['label']
          : S extends 'select' | '#custom-api-model'
            ? HTMLElementTagNameMap['select']
            : S extends '#custom-api-extra-models' | '#dev-desktop-project' | 'textarea'
              ? HTMLElementTagNameMap['textarea']
              : S extends 'details' | '.account-menu' | '[data-view="diagnostic-details"]'
                ? HTMLElementTagNameMap['details']
                : HTMLElement;
export const find = <S extends string>(selector: S) => root.querySelector<Control<S>>(selector)!;
export const view = <N extends string>(name: N) => find(`[data-view="${name}"]` as const);
export const control = (name: string) => find(`[data-action="${name}"]`) as HTMLButtonElement;

export function setLabel(element: HTMLElement, text: string, tone: string) {
  if (element.textContent !== text) element.textContent = text;
  if (element.dataset.tone !== tone) element.dataset.tone = tone;
}

export function notice(name: string, text: string, tone = '') {
  const element = view(name);
  setLabel(element, text, tone);
  element.hidden = !text;
}
