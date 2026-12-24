import type { Rpc, AgentData, ModelInfo } from '../types';
import { fitComposerPopup, selectModelState } from '../core/ui-core.ts';
import { t, state, $, escapeHtml } from '../core/runtime.ts';
import { codexIcon } from '../core/codex-icons.ts';
import { createPermissionSettings } from './permission-settings.ts';

export function createModels({ rpc }: { rpc: Rpc }) {
  const reasoningLabels: Record<string, string> = {
    none: 'None',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra High',
    max: 'Max',
    ultra: 'Ultra',
    persistent: 'Persistent',
  };
  function reasoningLabel(value: string) {
    return t(reasoningLabels[value] || String(value || 'Medium'));
  }
  function modelDisplay(model: ModelInfo | undefined, stripPrefix = false) {
    const value = String(model?.displayName || model?.model || state.selectedModel || 'Select model').trim();
    if (!stripPrefix) return value;
    return (
      value
        .replace(/^GPT-/i, '')
        .trim()
        .replace(
          /^(\d+(?:\.\d+)*)[- ](astra|sol|terra|luna)$/i,
          (_, version, family: string) => `${version} ${family[0].toUpperCase()}${family.slice(1).toLowerCase()}`,
        ) || value
    );
  }
  function selectedModel() {
    return state.models.find((x) => x.model === state.selectedModel);
  }
  function renderModels() {
    const saved = localStorage.getItem('codex-webui-model'),
      selection = selectModelState(state.models, saved ?? undefined);
    state.selectedModel = selection.model;
    updateEfforts(selection.effort);
    syncModelLabel();
    const menu = $('#modelMenu');
    if (!menu.hidden && menu.querySelector<HTMLElement>('.model-menu-view-models')!) renderModelSubmenu();
    else renderModelMenuMain();
  }
  function chooseEffort(value: string) {
    const effort = $('#effortSelect');
    if (!Array.from(effort.options).some(option => option.value === value)) return;
    effort.value = value;
    localStorage.setItem(`codex-webui-effort:${state.selectedModel}`, value);
    syncModelLabel();
  }
  function chooseModel(model: string) {
    if (!state.models.some(item => item.model === model)) return;
    const previous = $('#effortSelect').value;
    state.selectedModel = model;
    localStorage.setItem('codex-webui-model', model);
    updateEfforts(previous);
    syncModelLabel();
    renderModelMenuMain();
  }
  function syncModelLabel() {
    const model = selectedModel();
    $('#modelLabel').textContent = modelDisplay(model, true);
    const effort = $('#effortSelect').value;
    $('#modelPicker').dataset.reasoningEffort = effort;
    $('#effortLabel').hidden = !effort;
    $('#effortLabel').textContent = effort ? reasoningLabel(effort) : '';
  }
  function defaultEffort(model: ModelInfo | undefined, values: string[]) {
    const preferred = model?.defaultReasoningEffort;
    if (preferred && values.includes(preferred)) return preferred;
    return values.includes('medium') ? 'medium' : values[0] || '';
  }
  function updateEfforts(preferred: string) {
    const model = selectedModel(),
      effort = $('#effortSelect');
    effort.innerHTML = '';
    const supported = model?.supportedReasoningEfforts || [],
      values: string[] = supported.map((item) => item.reasoningEffort).filter(Boolean),
      saved = localStorage.getItem(`codex-webui-effort:${state.selectedModel}`),
      selected =
        [saved, preferred].find((value) => value && values.includes(value)) ?? defaultEffort(model, values);
    for (const value of values) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      option.selected = value === selected;
      effort.append(option);
    }
  }
  function contextUsageValue(tokenUsage?: AgentData) {
    const contextWindow = Number(tokenUsage?.modelContextWindow),
      totalTokens = Number(tokenUsage?.last?.totalTokens);
    if (!Number.isFinite(contextWindow) || contextWindow <= 0 || !Number.isFinite(totalTokens) || totalTokens < 0)
      return null;
    const usedTokens = Math.min(totalTokens, contextWindow),
      percent = (usedTokens / contextWindow) * 100;
    return Number.isFinite(percent)
      ? { percent, usedTokens, contextWindow, remainingTokens: Math.max(contextWindow - usedTokens, 0) }
      : null;
  }
  function renderContextUsage() {
    const indicator = $('#contextUsage'),
      usage = state.active?.id ? contextUsageValue(state.tokenUsage.get(state.active.id)) : null;
    if (!indicator) return;
    if (!usage) {
      indicator.hidden = true;
      indicator.removeAttribute('data-tooltip');
      return;
    }
    const percent = Math.max(0, Math.min(usage.percent, 100)),
      rounded = Math.round(percent),
      remaining = Math.max(0, 100 - rounded),
      usedThousands = Math.round(usage.usedTokens / 1000),
      windowThousands = Math.round(usage.contextWindow / 1000),
      status = rounded >= 50 ? `${rounded}% full` : `${rounded}% used (${remaining}% left)`;
    indicator.hidden = false;
    indicator.style.setProperty('--context-percent', String(percent));
    indicator.setAttribute('aria-label', `Context usage: ${rounded}%`);
    indicator.dataset.tooltip = `${t('Context window')}:\n${t(status)}\n${t(`${usedThousands}k / ${windowThousands}k tokens used`)}`;
  }
  function menuTitle(text: string, back = false) {
    return `<div class="model-menu-title-row">${back ? `<button type="button" class="model-menu-back" id="modelMenuBack" aria-label="${escapeHtml(t('Back'))}">${codexIcon('chevronLeft')}</button>` : ''}<div class="model-menu-title">${escapeHtml(t(text))}</div></div>`;
  }
  function renderModelMenuMain() {
    const menu = $('#modelMenu');
    const model = selectedModel();
    const effort = $('#effortSelect');
    const values = Array.from(effort.options, (option) => option.value);
    const adjustable = values.length > 1;
    const resetLabel = escapeHtml(t('Reset reasoning effort'));
    menu.innerHTML = `<div class="model-menu-view model-menu-view-main" role="group" aria-labelledby="reasoningMenuTitle">
      <span id="reasoningMenuTitle" class="model-menu-title sr-only">${escapeHtml(t('Reasoning'))}</span>
      ${values.length ? '<div class="model-reasoning-label"></div>' : ''}
      ${adjustable ? `<button type="button" class="model-reasoning-reset" aria-label="${resetLabel}" title="${resetLabel}">${codexIcon('refreshCw')}</button>` : ''}
      <button type="button" class="model-submenu-button" id="modelSubmenuButton" title="${escapeHtml(modelDisplay(model))}"><span>${escapeHtml(modelDisplay(model, true))}</span>${codexIcon('chevronRight')}</button>
      ${
        adjustable
          ? `<div class="model-reasoning-track">
        <div class="model-reasoning-ticks" aria-hidden="true">${values.map(() => '<span></span>').join('')}</div>
        <input class="model-reasoning-slider" type="range" min="0" max="${values.length - 1}" step="1" aria-label="${escapeHtml(t('Reasoning effort'))}">
      </div>`
          : ''
      }
    </div>`;
    menu.querySelector<HTMLButtonElement>('#modelSubmenuButton')!.onclick = () => {
      renderModelSubmenu();
      focusModelOption();
    };
    if (!values.length) return;
    const label = menu.querySelector<HTMLElement>('.model-reasoning-label')!;
    const slider = menu.querySelector<HTMLInputElement>('.model-reasoning-slider');
    const track = menu.querySelector<HTMLElement>('.model-reasoning-track');
    function showEffort() {
      label.textContent = reasoningLabel(effort.value);
      if (!slider || !track) return;
      slider.value = String(effort.selectedIndex);
      slider.setAttribute('aria-valuetext', label.textContent);
      track.style.setProperty('--reasoning-progress', String(effort.selectedIndex / (values.length - 1)));
    }
    if (slider)
      slider.oninput = () => {
        chooseEffort(values[slider.valueAsNumber]);
        showEffort();
      };
    const reset = menu.querySelector<HTMLButtonElement>('.model-reasoning-reset');
    if (reset)
      reset.onclick = () => {
        localStorage.removeItem(`codex-webui-effort:${state.selectedModel}`);
        effort.value = defaultEffort(model, values);
        syncModelLabel();
        showEffort();
      };
    showEffort();
  }
  function renderModelSubmenu() {
    const menu = $('#modelMenu');
    menu.innerHTML = `<div class="model-menu-view model-menu-view-models">${menuTitle('Model', true)}<div class="model-menu-list model-list"></div></div>`;
    menu.querySelector<HTMLElement>('#modelMenuBack')!.onclick = () => {
      renderModelMenuMain();
      $('#modelSubmenuButton').focus();
    };
    const list = menu.querySelector<HTMLElement>('.model-list')!;
    for (const model of state.models) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'model-option';
      button.role = 'menuitemradio';
      button.dataset.model = model.model;
      button.setAttribute('aria-checked', String(model.model === state.selectedModel));
      button.innerHTML = `<span class="model-option-copy"><strong>${escapeHtml(modelDisplay(model))}</strong>${model.description ? `<small>${escapeHtml(model.description)}</small>` : ''}</span><span class="model-check">${model.model === state.selectedModel ? codexIcon('check') : ''}</span>`;
      button.onclick = () => {
        chooseModel(model.model);
        $('#modelSubmenuButton').focus();
      };
      list.append(button);
    }
  }
  function focusModelOption() {
    const option = $('#modelMenu').querySelector<HTMLButtonElement>('.model-option[aria-checked="true"]');
    (option ?? $('#modelMenuBack')).focus();
  }
  function openModelMenu(view = 'main') {
    if (view === 'models') renderModelSubmenu();
    else renderModelMenuMain();
    const menu = $('#modelMenu');
    menu.hidden = false;
    fitComposerPopup(menu);
    $('#modelButton').setAttribute('aria-expanded', 'true');
    if (view === 'models') focusModelOption();
    else {
      const slider = $('#modelMenu').querySelector<HTMLInputElement>('.model-reasoning-slider');
      (slider ?? $('#modelSubmenuButton')).focus({ preventScroll: true });
    }
  }
  function toggleModelMenu() {
    const menu = $('#modelMenu');
    if (menu.hidden) openModelMenu();
    else closeModelMenu();
  }
  function closeModelMenu() {
    const menu = $('#modelMenu');
    menu.hidden = true;
    $('#modelButton').setAttribute('aria-expanded', 'false');
  }
  const permissions = createPermissionSettings({ rpc, closeModelMenu });
  return {
    ...permissions,
    renderModels,
    chooseModel,
    chooseEffort,
    renderContextUsage,
    toggleModelMenu,
    syncModelLabel,
    renderModelMenuMain,
    closeModelMenu,
    modelDisplay,
    reasoningLabel,
    openModelMenu,
  };
}
