import { statfs } from 'node:fs/promises';

export async function ensureUploadSpace(path: string, bytes: number, sample: (path: string) => Promise<{ bavail: number; bsize: number }> = statfs) {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  const disk = await sample(path).catch(() => null);
  if (disk && disk.bavail * disk.bsize < bytes)
    throw Object.assign(new Error('Server disk is full. Free space and retry.'), { code: 'ENOSPC' });
}
