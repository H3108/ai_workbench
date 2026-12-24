export function createModelForm({
  customUrl,
  customModel,
  manualModel,
  apiKeyInput,
  extraModels,
  control,
  view,
  notice,
  getState,
}: {
  customUrl: HTMLInputElement;
  customModel: HTMLSelectElement;
  manualModel: HTMLInputElement;
  apiKeyInput: HTMLInputElement;
  extraModels: HTMLTextAreaElement;
  control: (name: string) => HTMLButtonElement;
  view: (name: string) => HTMLElement;
  notice: (name: string, text: string, tone: string) => void;
  getState: () => {
    gateway?: { baseUrl: string } | null;
    appServer?: boolean;
    busy: string | null;
    apiFormMode: string | null;
    statusUnavailable: boolean;
  };
}) {
  const manualModelChoice = '\u0000';
  let customApiModels: string[] | null = null;
  function customApiFeedback(text: string, tone = '') {
    const feedback = view('custom-api-feedback');
    feedback.classList.toggle('notice', Boolean(tone));
    feedback.classList.toggle('muted', !tone);
    notice('custom-api-feedback', text, tone);
  }

  function savedKeyAvailable() {
    try {
      const url = new URL(customUrl.value.trim());
      const baseUrl = url.href.replace(/\/+$/, '');
      const saved = getState().gateway?.baseUrl;
      return saved === baseUrl || (saved === url.origin && baseUrl === url.origin + '/v1');
    } catch {
      return false;
    }
  }

  function setCustomApiModels(models: string[] | null, preferred = '') {
    customApiModels = models;
    const options = [new Option('请选择默认模型', '')];
    if (models?.length) {
      for (const model of models) options.push(new Option(model, model));
      options.push(new Option('手动输入模型 ID', manualModelChoice));
    }
    customModel.replaceChildren(...options);
    if (models?.length && preferred)
      customModel.value = models.includes(preferred) ? preferred : manualModelChoice;
    manualModel.value = preferred;
  }

  function isManualCustomModel() {
    return !customApiModels?.length || customModel.value === manualModelChoice;
  }

  function selectedCustomModel() {
    return isManualCustomModel() ? manualModel.value.trim() : customModel.value;
  }

  function renderCustomApi() {
    const { busy, apiFormMode, statusUnavailable, appServer } = getState();
    const custom = apiFormMode === 'custom';
    const inactive = !appServer || statusUnavailable || Boolean(busy);
    const manual = custom && isManualCustomModel();
    const useSavedKey = custom && savedKeyAvailable();
    apiKeyInput.required = !useSavedKey;
    apiKeyInput.placeholder = useSavedKey ? '留空可沿用已保存的 API Key' : '';
    apiKeyInput.disabled = Boolean(busy);
    customUrl.disabled = Boolean(busy);
    control('test-custom-api').disabled = inactive;
    control('test-custom-api').textContent = busy === 'login/custom-api/models' ? '正在获取…' : '获取模型列表';
    view('custom-model-list').hidden = !customApiModels?.length;
    customModel.disabled = !customApiModels?.length || inactive;
    customModel.required = custom && !manual;
    view('manual-model').hidden = !manual;
    manualModel.required = manual;
    manualModel.disabled = !manual || inactive;
    extraModels.disabled = !custom || inactive;
    (view('save-api-key') as HTMLButtonElement).disabled = inactive;
    view('save-api-key').textContent = ['login/custom-api', 'login/api-key'].includes(busy ?? '')
      ? '正在保存…'
      : custom
        ? '保存第三方 API 配置'
        : '保存 API Key';
  }

  return { customApiFeedback, setCustomApiModels, selectedCustomModel, renderCustomApi };
}
