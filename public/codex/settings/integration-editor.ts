import { toError } from '../../common/errors.js';
import type { Translator } from '../types';

export function createIntegrationEditor({ $, t, currentPage, refreshPage }: {
  $: typeof import('../core/runtime').$;
  t: Translator;
  currentPage: () => string;
  refreshPage: (page: string) => Promise<void>;
}) {
  const editor = document.querySelector<HTMLDialogElement>('#integrationEditor')!;
  const editorForm = document.querySelector<HTMLFormElement>('#integrationEditorForm')!;
  const editorError = $('#integrationEditorError');
  const editorSave = editorForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  $('#integrationEditorCancel').onclick = () => editor.close();

  function editorField(label: string, control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) {
    const field = document.createElement('label');
    field.className = 'integration-editor-field';
    const caption = document.createElement('span');
    caption.textContent = t(label);
    if (control instanceof HTMLInputElement && control.type === 'checkbox') field.append(control, caption);
    else field.append(caption, control);
    return field;
  }

  function showEditor(title: string, fields: HTMLElement[], save: () => Promise<unknown>, saveLabel = 'Save') {
    if (editor.open || editorSave.disabled) return;
    const page = currentPage();
    $('#integrationEditorTitle').textContent = t(title);
    $('#integrationEditorFields').replaceChildren(...fields);
    editorError.hidden = true;
    editorSave.textContent = t(saveLabel);
    editor.showModal();
    editorForm.onsubmit = async event => {
      event.preventDefault();
      editorSave.disabled = true;
      editorError.hidden = true;
      try {
        await save();
        editor.close();
        if (currentPage() === page) await refreshPage(page);
      } catch (cause) {
        editorError.textContent = t(toError(cause).message);
        editorError.hidden = false;
      } finally {
        editorSave.disabled = false;
      }
    };
  }

  function action(label: string, run: () => void | Promise<unknown>) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'thread-action-button';
    button.textContent = t(label);
    button.onclick = async () => {
      button.disabled = true;
      try {
        await run();
      } catch (cause) {
        const error = toError(cause);
        $('#integrationListStatus').textContent = t(error?.message || 'Could not update integration');
      } finally {
        button.disabled = false;
      }
    };
    return button;
  }

  return { editorField, showEditor, action };
}
