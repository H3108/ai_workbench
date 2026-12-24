import { isRecord, type Params } from '../../../shared/contracts';
import { t } from '../core/runtime';

export function renderInputRequest(
  card: HTMLElement,
  method: string,
  p: Params,
  submit: (result: unknown) => void,
  stop: () => void,
) {
  const mcp = method === 'mcpServer/elicitation/request';
  const form = document.createElement('form');
  form.className = 'request-input';
  const title = document.createElement('strong');
  title.textContent = mcp ? String(p.serverName || 'MCP') : t('Input required');
  form.append(title);
  if (mcp) {
    const message = document.createElement('p');
    message.textContent = String(p.message || '');
    form.append(message);
  }
  const fields = new Map<string, () => unknown>();
  function field(
    key: string,
    caption: string,
    secret: boolean,
    choices: string[],
    custom: boolean,
    required: boolean,
    kind = 'string',
    schema: Params = {},
    descriptions: string[] = [],
    choiceLabels = choices,
  ) {
    if (!key || fields.has(key)) return false;
    const label = document.createElement('label');
    label.textContent = caption;
    const input = document.createElement('input');
    input.type = secret ? 'password' : kind === 'number' || kind === 'integer' ? 'number' : 'text';
    if (input.type === 'number') input.step = kind === 'integer' ? '1' : 'any';
    input.autocomplete = 'off';
    input.required = required;
    if (input.type === 'number') {
      if (typeof schema.minimum === 'number') input.min = String(schema.minimum);
      if (typeof schema.maximum === 'number') input.max = String(schema.maximum);
    } else {
      if (typeof schema.minLength === 'number') input.minLength = schema.minLength;
      if (typeof schema.maxLength === 'number') input.maxLength = schema.maxLength;
      if (schema.format === 'uri') input.type = 'url';
      if (schema.format === 'email') input.type = 'email';
      if (schema.format === 'date') input.type = 'date';
      if (schema.format === 'date-time') input.type = 'datetime-local';
    }
    if (typeof schema.default === 'string' || typeof schema.default === 'number') input.value = String(schema.default);
    if (input.type === 'datetime-local' && typeof schema.default === 'string') {
      const date = new Date(schema.default);
      if (!Number.isNaN(date.getTime())) input.value = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    let value = () => input.value;
    if (choices.length) {
      const select = document.createElement('select');
      select.required = required;
      select.add(new Option(t('Choose an option'), ''));
      choices.forEach((v, i) => select.add(new Option(choiceLabels[i] ?? v, String(i))));
      if (schema.default !== undefined) {
        const index = choices.indexOf(String(schema.default));
        if (index >= 0) select.value = String(index);
      }
      if (custom) select.add(new Option(t('Other'), 'custom'));
      label.append(select);
      if (descriptions.some(Boolean)) {
        const details = document.createElement('ul');
        details.className = 'request-choice-descriptions';
        choices.forEach((choice, index) => {
          if (!descriptions[index]) return;
          const row = document.createElement('li');
          const name = document.createElement('strong');
          name.textContent = choice;
          row.append(name, document.createTextNode(' — ' + descriptions[index]));
          details.append(row);
        });
        label.append(details);
      }
      input.hidden = input.disabled = true;
      select.onchange = () => {
        input.hidden = input.disabled = select.value !== 'custom';
      };
      value = () => (select.value === 'custom' ? input.value : select.value ? choices[Number(select.value)] : '');
    }
    if (!choices.length || custom) label.append(input);
    form.append(label);
    fields.set(key, () => {
      const raw = value();
      if (!mcp) return { answers: [raw] };
      if (!raw) return undefined;
      if (input.type === 'datetime-local') return new Date(raw).toISOString();
      return kind === 'boolean' ? raw === 'true' : kind === 'integer' || kind === 'number' ? Number(raw) : raw;
    });
    return true;
  }
  function enumOptions(schema: Params): { values: string[]; labels: string[] } | null {
    const titled = schema.oneOf ?? schema.anyOf;
    if (Array.isArray(titled) && titled.length && titled.every(option => isRecord(option) && typeof option.const === 'string' && typeof option.title === 'string')) {
      return { values: titled.map(option => option.const as string), labels: titled.map(option => option.title as string) };
    }
    if (Array.isArray(schema.enum) && schema.enum.length && schema.enum.every(value => typeof value === 'string')) {
      const values = schema.enum as string[];
      const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
      return { values, labels: values.map((value, index) => typeof names[index] === 'string' ? names[index] : value) };
    }
    return null;
  }
  function multiField(key: string, caption: string, schema: Params, required: boolean) {
    if (!isRecord(schema.items)) return false;
    const options = enumOptions(schema.items);
    if (!options) return false;
    const label = document.createElement('label');
    label.textContent = caption;
    const select = document.createElement('select');
    select.multiple = true;
    select.size = Math.min(6, options.values.length);
    select.required = required;
    options.values.forEach((value, index) => {
      const selected = Array.isArray(schema.default) && schema.default.includes(value);
      select.add(new Option(options.labels[index], value, selected, selected));
    });
    const read = () => Array.from(select.selectedOptions, option => option.value);
    const min = typeof schema.minItems === 'number' ? schema.minItems : 0;
    const max = typeof schema.maxItems === 'number' ? schema.maxItems : options.values.length;
    function validate() {
      const count = read().length;
      const invalid = (required || count > 0) && (count < min || count > max);
      select.setCustomValidity(invalid ? t('Choose between {min} and {max} options', { min, max }) : '');
    }
    select.onchange = validate;
    validate();
    label.append(select);
    form.append(label);
    fields.set(key, () => read().length || required ? read() : undefined);
    return true;
  }
  function buildFields() {
    if (!mcp) {
      return (
        Array.isArray(p.questions) &&
        p.questions.length > 0 &&
        p.questions.every((q: unknown) => {
          if (!isRecord(q) || typeof q.id !== 'string' || typeof q.question !== 'string') return false;
          const options = Array.isArray(q.options)
            ? q.options.filter((v): v is Params => isRecord(v) && typeof v.label === 'string')
            : [];
          const caption = typeof q.header === 'string' && q.header ? q.header + ' · ' + q.question : q.question;
          return field(q.id, caption, q.isSecret === true, options.map(v => String(v.label)), q.isOther === true, true,
            'string', {}, options.map(v => typeof v.description === 'string' ? v.description : ''));
        })
      );
    }
    const schema = p.requestedSchema;
    if (p.mode === 'url' && typeof p.url === 'string') {
      try {
        const url = new URL(p.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
        const link = document.createElement('a');
        link.href = url.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = url.href;
        form.append(link);
        return true;
      } catch { return false; }
    }
    if (p.mode !== 'form' || !isRecord(schema) || !isRecord(schema.properties)) return false;
    const required = Array.isArray(schema.required) ? schema.required : [];
    return Object.entries(schema.properties).every(([key, s]) => {
      if (
        !isRecord(s) ||
        typeof s.type !== 'string' ||
        !['string', 'boolean', 'integer', 'number', 'array'].includes(s.type)
      )
        return false;
      if (Object.keys(s).some((k) => !['type', 'title', 'description', 'enum', 'enumNames', 'oneOf', 'items', 'minItems', 'maxItems', 'default', 'minimum', 'maximum', 'minLength', 'maxLength', 'format'].includes(k)))
        return false;
      const caption = String(s.title || key) + (s.description ? ' · ' + String(s.description) : '');
      if (s.type === 'array') return multiField(key, caption, s, required.includes(key));
      if (s.format != null && !['uri', 'email', 'date', 'date-time'].includes(String(s.format))) return false;
      if (s.enum && (!Array.isArray(s.enum) || !s.enum.length || !s.enum.every(v => typeof v === (s.type === 'integer' ? 'number' : s.type)))) return false;
      const options = enumOptions(s);
      if (s.oneOf && !options) return false;
      const choices = options?.values ?? (Array.isArray(s.enum) ? s.enum.map(String) : s.type === 'boolean' ? ['true', 'false'] : []);
      return field(
        key,
        caption,
        false,
        choices,
        false,
        required.includes(key),
        s.type,
        s,
        [],
        options?.labels ?? (s.type === 'boolean' ? [t('Yes'), t('No')] : choices),
      );
    });
  }
  const supported = buildFields();
  if (!supported) {
    form.querySelectorAll('label').forEach((node) => node.remove());
    const help = document.createElement('p');
    help.textContent = t('Open this request in a compatible Codex client or cancel it here.');
    form.append(help);
  }
  const actions = document.createElement('div');
  actions.className = 'approval-actions-main';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'approval-deny';
  cancel.textContent = t(mcp ? 'Decline' : 'Stop task');
  cancel.onclick = () => (mcp ? submit({ action: 'decline', content: null, _meta: null }) : stop());
  actions.append(cancel);
  if (supported) {
    const send = document.createElement('button');
    send.className = 'approval-primary';
    send.type = 'submit';
    send.textContent = t(p.mode === 'url' ? 'Continue' : 'Submit');
    actions.append(send);
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!supported) return;
    const answers = Object.fromEntries([...fields].map(([key, read]) => [key, read()]));
    submit(mcp ? { action: 'accept', content: p.mode === 'url' ? null : answers, _meta: null } : { answers });
  };
  form.append(actions);
  card.append(form);
}
