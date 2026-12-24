import type { Translator } from './types';

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

let nextErrorId = 0;

function validationMessage(field: Field, t: Translator) {
  const validity = field.validity;
  if (validity.valueMissing) return t(field instanceof HTMLSelectElement ? 'Choose an option' : 'Enter a value');
  if (validity.badInput) return t('Enter a valid number or date');
  if (validity.typeMismatch) return t(field instanceof HTMLInputElement && field.type === 'url'
    ? 'Enter a valid URL' : 'Enter a valid value');
  if (validity.rangeUnderflow) return t('Enter a value greater than or equal to {min}', { min: field.getAttribute('min') });
  if (validity.rangeOverflow) return t('Enter a value less than or equal to {max}', { max: field.getAttribute('max') });
  if (validity.stepMismatch) return t('Enter a value in the required increments');
  if (validity.tooLong) return t('Enter no more than {max} characters', { max: field.getAttribute('maxlength') });
  if (validity.tooShort) return t('Enter at least {min} characters', { min: field.getAttribute('minlength') });
  if (validity.patternMismatch) return t('Enter a value in the required format');
  return t(field.validationMessage || 'Enter a valid value');
}

export function mountFormValidation(t: Translator) {
  const errors = new WeakMap<Field, HTMLElement>();
  let firstInvalid: Field | null = null;
  const isField = (target: EventTarget | null): target is Field =>
    target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement;

  function clear(field: Field) {
    const error = errors.get(field);
    if (!error) return;
    field.removeAttribute('aria-invalid');
    const descriptions = (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== error.id);
    if (descriptions.length) field.setAttribute('aria-describedby', descriptions.join(' '));
    else field.removeAttribute('aria-describedby');
    error.remove();
    errors.delete(field);
  }

  function show(field: Field) {
    let error = errors.get(field);
    if (!error) {
      error = document.createElement('span');
      error.id = 'app-field-error-' + ++nextErrorId;
      error.className = 'app-field-error';
      error.setAttribute('role', 'alert');
      const anchor = field.closest('.field') || field;
      anchor.after(error);
      errors.set(field, error);
      field.setAttribute('aria-describedby', [field.getAttribute('aria-describedby'), error.id].filter(Boolean).join(' '));
    }
    field.setAttribute('aria-invalid', 'true');
    error.textContent = validationMessage(field, t);
  }

  document.addEventListener('invalid', event => {
    if (!isField(event.target)) return;
    event.preventDefault();
    const field = event.target;
    show(field);
    if (!firstInvalid) {
      firstInvalid = field;
      setTimeout(() => {
        const target = firstInvalid;
        firstInvalid = null;
        if (!target?.isConnected) return;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }, 0);
    }
  }, true);

  function update(event: Event) {
    if (!isField(event.target) || !errors.has(event.target)) return;
    if (event.target.validity.valid) clear(event.target);
    else show(event.target);
  }
  document.addEventListener('input', update);
  document.addEventListener('change', event => {
    update(event);
    if (isField(event.target) && event.target.form) {
      for (const field of event.target.form.elements) {
        if (isField(field) && (!field.willValidate || field.validity.valid)) clear(field);
      }
    }
  });
  document.addEventListener('reset', event => {
    if (event.target instanceof HTMLFormElement)
      for (const field of event.target.elements) if (isField(field)) clear(field);
  });
  document.addEventListener('close', event => {
    if (event.target instanceof HTMLDialogElement && !event.target.open) {
      for (const field of event.target.querySelectorAll('input, select, textarea')) {
        if (isField(field)) clear(field);
      }
    }
  }, true);
}
