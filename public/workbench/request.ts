import { translate } from '../common/i18n.js';

type RequestMessages = {
  network: string;
  failure: (status: number) => string;
  invalid?: string;
};

export async function workbenchRequest(path: string, options: RequestInit, messages: RequestMessages) {
  let response: Response;
  try {
    response = await fetch(path, { cache: 'no-store', ...options });
  } catch {
    throw new Error(messages.network);
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok || (!messages.invalid && !payload)) {
    const message = typeof payload?.error === 'string' && payload.error
      ? payload.error : messages.failure(response.status);
    throw Object.assign(new Error(translate(message, 'zh-CN')), { status: response.status });
  }
  if (payload === null) throw new Error(messages.invalid);
  return payload;
}
