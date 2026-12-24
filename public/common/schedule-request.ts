// Reuse an ID only for retries of this form submission, including after a page switch.
const submissions = new WeakMap<HTMLFormElement, { body: string; id: string }>();

export function scheduleRequestId(form: HTMLFormElement, payload: object) {
  const body = JSON.stringify(payload);
  const previous = submissions.get(form);
  if (previous?.body === body) return previous.id;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  if (!previous) form.addEventListener('reset', () => submissions.delete(form), { once: true });
  submissions.set(form, { body, id });
  return id;
}
