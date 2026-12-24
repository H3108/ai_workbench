import { state, t, toast } from '../core/runtime.ts';
import { toError } from '../../common/errors.js';
import { folderAttachmentMaxBytes, folderAttachmentMaxFiles, folderManifestMaxBytes } from '../../../shared/folder-attachment';
import { maxAttachmentBytes, uploadChunkBytes } from '../../../shared/file-upload';
import { uploadInChunks, type UploadProgress } from './resumable-upload';
export { maxAttachmentBytes };

export function touchDraftAttachment(path: string, discarded = false) {
  void fetch('/api/files/draft', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, discarded }), keepalive: true }).catch(() => {});
}

export async function uploadAttachmentFolder(files: File[], signal: AbortSignal, report: UploadProgress) {
  if (!files.length || files.length > folderAttachmentMaxFiles ||
      files.reduce((size, file) => size + file.size, 0) > folderAttachmentMaxBytes) {
    throw new Error(t('Folder attachments support up to 200 files and 25 MB total'));
  }
  const ordered = [...files].sort((a, b) => a.webkitRelativePath.localeCompare(b.webkitRelativePath));
  const name = ordered[0].webkitRelativePath.split('/')[0];
  const manifest = new TextEncoder().encode(JSON.stringify(ordered.map(file => ({
    path: file.webkitRelativePath, size: file.size,
  }))));
  if (!name || manifest.length > folderManifestMaxBytes) throw new Error(t('Could not save the folder attachment'));
  const prefix = new ArrayBuffer(4);
  new DataView(prefix).setUint32(0, manifest.length);
  const bundle = new Blob([prefix, manifest, ...ordered]);
  const path = await uploadInChunks(bundle, name, signal, report, 'folder');
  return { id: 'attachmentFolder:' + path, source: 'attachmentFolder', path,
    title: name, icon: 'folderOpen' };
}
export async function uploadAttachmentFiles(
  renderContextTray: () => void,
  attachments: { file: File; clipboardBytes: Promise<ArrayBuffer | null> | null }[],
  draftIsCurrent: () => boolean,
  signal: AbortSignal,
  report: UploadProgress,
) {
  for (const { file, clipboardBytes } of attachments) {
    if (!draftIsCurrent()) break;
    try {
      if (file.size > maxAttachmentBytes) throw new Error(t('Files must be 25 MB or smaller'));
      const body = clipboardBytes ? await clipboardBytes : file;
      if (!draftIsCurrent()) break;
      if (!body) throw new Error(t('Could not read the clipboard image. Copy it again and retry.'));
      let path: string;
      if (file.size > uploadChunkBytes) {
        report(file.name, null, file.size);
        path = await uploadInChunks(body instanceof Blob ? body : new Blob([body]), file.name, signal, report);
      } else {
        report(file.name, null, file.size);
        let response;
        try {
          response = await fetch(`/api/files/upload?name=${encodeURIComponent(file.name)}&draft=1`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body,
            signal,
          });
        } catch (cause) {
          const error = toError(cause);
          if (signal.aborted) break;
          if (!(error instanceof TypeError)) throw error;
          throw new Error(t('Could not reach the upload service. Check your connection and retry.'));
        }
        const result = await response.json().catch(() => null);
        if (!response.ok || !result?.path) {
          const message = response.status === 401
            ? 'The upload session expired. Sign in again and retry.'
            : response.status === 404
              ? 'The server does not support uploads. Restart AI Workbench and reload the page.'
              : result?.error || 'Upload failed (HTTP {status})';
          throw new Error(t(message, { status: response.status }));
        }
        path = result.path;
      }
      if (!draftIsCurrent()) { touchDraftAttachment(path, true); break; }
      const isImage =
        /^image\/(?:png|jpe?g|gif|webp)$/i.test(file.type) && /\.(?:png|jpe?g|gif|webp)$/i.test(file.name);
      const source = isImage ? 'image' : 'attachment';
      state.composerMentions.push({
        id: `${source}:${path}`,
        source,
        path,
        title: file.name,
        icon: 'file',
      });
      renderContextTray();
    } catch (cause) {
      const error = toError(cause);
      if (error?.name === 'AbortError' || !draftIsCurrent()) break;
      toast(t('Upload of {file} failed. {reason}', { file: file.name, reason: error.message }));
    }
  }
}
