import { uploadChunkBytes } from '../../../shared/file-upload';
import { t } from '../core/runtime';

export type UploadProgress = (name: string, received: number | null, total: number, retrying?: boolean) => void;

async function uploadIdentity(file: Blob, name: string, kind: 'file' | 'folder') {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  if (!crypto.subtle) return { id, key: '' };
  try {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const key = 'codex-upload:' + JSON.stringify(kind === 'file' ? [name, file.size, hash] : [kind, name, file.size, hash]);
    const saved = sessionStorage.getItem(key);
    if (saved && /^[a-f0-9]{32}$/.test(saved)) return { id: saved, key, resume: true };
    sessionStorage.setItem(key, id);
    return { id, key };
  } catch {
    return { id, key: '' };
  }
}

function waitForRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delay);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function uploadInChunks(file: Blob, name: string, signal: AbortSignal, report: UploadProgress, kind: 'file' | 'folder' = 'file') {
  const { id, key, resume } = await uploadIdentity(file, name, kind);
  let offset = 0;
  let confirmed = 0;
  let failures = 0;
  let checkOffset = Boolean(resume);
  while (offset < file.size) {
    signal.throwIfAborted();
    report(name, offset, file.size);
    const query = new URLSearchParams({ id, name, kind, size: String(file.size), offset: String(offset) });
    let response: Response | undefined;
    let result: { offset?: number; path?: string; retry?: boolean; error?: string } | null = null;
    try {
      response = await fetch('/api/files/upload-chunk?' + query, checkOffset ? {
        method: 'GET', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      } : {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' },
        body: file.slice(offset, offset + uploadChunkBytes),
        signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
      });
      result = await response.json();
    } catch {
      signal.throwIfAborted();
    }
    if (response && result) {
      if ((response.ok || response.status === 409) && Number.isSafeInteger(result.offset) &&
          result.offset! >= 0 && result.offset! <= file.size) {
        if (result.offset === file.size && typeof result.path === 'string') {
          report(name, file.size, file.size);
          if (key) try { sessionStorage.removeItem(key); } catch {}
          return result.path;
        }
        if (result.offset !== offset && result.offset! < file.size) {
          offset = result.offset!;
          checkOffset = false;
          if (offset > confirmed) { confirmed = offset; failures = 0; }
          else if (++failures > 5) break;
          continue;
        }
        if (checkOffset && response.ok && result.offset === offset) {
          checkOffset = false;
          continue;
        }
      }
      if (response.status === 401) throw new Error(t('The upload session expired. Sign in again and retry.'));
      if (response.status === 507) throw new Error(t('Server disk is full. Free space and retry.'));
      if (!response.ok && response.status < 500 && !result.retry && result.offset === undefined)
        throw new Error(t(result.error || 'Upload failed (HTTP {status})', { status: response.status }));
    }
    if (++failures > 5) break;
    checkOffset = true;
    report(name, offset, file.size, true);
    await waitForRetry(Math.min(8000, 500 * 2 ** (failures - 1)), signal);
  }
  throw new Error(t(key ? 'Upload interrupted. Select the same file to resume.' : 'Could not reach the upload service. Check your connection and retry.'));
}
