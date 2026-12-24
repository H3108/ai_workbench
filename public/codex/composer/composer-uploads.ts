import { $, state, t, toast } from '../core/runtime.ts';
import { toError } from '../../common/errors.js';
import { uploadAttachmentFiles, uploadAttachmentFolder, maxAttachmentBytes, touchDraftAttachment } from './attachments.ts';
import { captureBrowserTab, mountSketch } from './composer-visual-attachments.ts';
import type { UploadProgress } from './resumable-upload';

export function mountComposerUploads({ renderContextTray, syncControls, currentDraftId }: {
  renderContextTray: () => void;
  syncControls: () => void;
  currentDraftId: () => number;
}) {
  const composer = $('#composer');
  const attachmentInput = $('#composerFileInput');
  const folderInput = document.querySelector<HTMLInputElement>('#composerFolderInput')!;
  const uploadStatus = document.querySelector<HTMLElement>('#composerUploadStatus')!;
  const uploadLabel = uploadStatus.querySelector<HTMLElement>('[data-upload-label]')!;
  const uploadProgress = uploadStatus.querySelector<HTMLProgressElement>('progress')!;
  let attachmentUploadQueue = Promise.resolve();
  let pendingAttachmentUploads = 0;
  let activeUploadController: AbortController | null = null;
  const drawSketch = mountSketch(file => queueAttachmentUploads([file]));

  attachmentInput.onchange = () => {
    const files = [...(attachmentInput.files ?? [])];
    attachmentInput.value = '';
    queueAttachmentUploads(files);
  };
  folderInput.onchange = () => {
    const files = [...(folderInput.files ?? [])];
    folderInput.value = '';
    if (!files.length) return;
    queueAttachmentWork(async (current, signal, report) => {
      report(files[0].webkitRelativePath.split('/')[0] || t('Folder'), null, 0);
      const folder = await uploadAttachmentFolder(files, signal, report);
      if (!current()) { touchDraftAttachment(folder.path, true); return; }
      state.composerMentions.push(folder);
      renderContextTray();
    });
  };
  composer.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    composer.classList.add('attachment-drag-over');
  });
  composer.addEventListener('dragleave', (event) => {
    if (event.relatedTarget instanceof Node && composer.contains(event.relatedTarget)) return;
    composer.classList.remove('attachment-drag-over');
  });
  composer.addEventListener('drop', (event) => {
    composer.classList.remove('attachment-drag-over');
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    queueAttachmentUploads(files);
  });
  $('#prompt').addEventListener('paste', (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const isImage = (file: File | null): file is File => !!file && file.type.startsWith('image/');
    const images = [...clipboard.files].filter(isImage);
    const files = images.length
      ? images
      : [...clipboard.items]
          .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
          .map((item) => item.getAsFile())
          .filter(isImage);
    if (!files.length) return;
    if (!clipboard.getData('text/plain')) event.preventDefault();
    queueAttachmentUploads(
      files.map((file) => {
        if (file.name) return file;
        const extension = file.type
          .split('/')[1]
          .split('+')[0]
          .replace(/[^a-z0-9]/gi, '');
        return new File([file], `clipboard-image.${extension || 'png'}`, { type: file.type });
      }),
      { fromClipboard: true },
    );
  });
  function queueAttachmentUploads(files: File[], { fromClipboard = false } = {}) {
    if (!files.length) return;
    // Read clipboard-backed files before waiting for earlier uploads.
    const attachments = files.map((file: File) => ({
      file,
      clipboardBytes:
        fromClipboard && file.size <= maxAttachmentBytes ? file.arrayBuffer().catch(() => null) : null,
    }));
    queueAttachmentWork((current, signal, report) => uploadAttachmentFiles(renderContextTray, attachments, current, signal, report));
  }

  async function attachBrowserTab() {
    const draftId = currentDraftId();
    pendingAttachmentUploads++;
    syncControls();
    try {
      const file = await captureBrowserTab();
      if (draftId === currentDraftId()) queueAttachmentUploads([file]);
    } catch (cause) {
      const error = toError(cause);
      if (draftId === currentDraftId() && error.name !== 'NotAllowedError') toast(t(error.message));
    } finally {
      if (draftId === currentDraftId()) {
        pendingAttachmentUploads--;
        syncControls();
      }
    }
  }

  function queueAttachmentWork(work: (current: () => boolean, signal: AbortSignal, report: UploadProgress) => Promise<void>) {
    const draftId = currentDraftId();
    const draftIsCurrent = () => currentDraftId() === draftId;
    pendingAttachmentUploads++;
    syncControls();
    attachmentUploadQueue = attachmentUploadQueue
      .then(async () => {
        if (!draftIsCurrent()) return;
        const controller = new AbortController();
        activeUploadController = controller;
        const report: UploadProgress = (name, received, total, retrying) => {
          if (!draftIsCurrent() || controller.signal.aborted) return;
          const percent = received === null || total === 0 ? null : Math.floor(received / total * 100);
          uploadLabel.textContent = retrying
            ? t('Reconnecting upload: {file}', { file: name })
            : percent === null ? t('Uploading {file}', { file: name })
              : t('Uploading {file} · {percent}%', { file: name, percent });
          if (percent === null) uploadProgress.removeAttribute('value');
          else uploadProgress.value = percent;
          uploadStatus.hidden = false;
        };
        try {
          await work(draftIsCurrent, controller.signal, report);
        } catch (cause) {
          if (draftIsCurrent() && !controller.signal.aborted) toast(t(toError(cause).message));
        } finally {
          if (activeUploadController === controller) {
            activeUploadController = null;
            uploadStatus.hidden = true;
          }
        }
      })
      .finally(() => {
        if (!draftIsCurrent()) return;
        pendingAttachmentUploads--;
        syncControls();
      });
  }

  function reset() {
    activeUploadController?.abort();
    attachmentUploadQueue = Promise.resolve();
    pendingAttachmentUploads = 0;
    uploadStatus.hidden = true;
  }

  return {
    chooseAttachment: () => attachmentInput.click(),
    chooseFolder: () => folderInput.click(),
    drawSketch,
    attachBrowserTab,
    isUploading: () => pendingAttachmentUploads > 0,
    reset,
  };
}
