import type { IncomingMessage } from "node:http";
import { lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { folderAttachmentMaxBytes, folderAttachmentMaxFiles, folderManifestMaxBytes } from "../../shared/folder-attachment";
import { isRecord } from "../../shared/contracts";
import { ensureUploadSpace } from './storage-capacity';

function folderPath(field: string) {
  const path = decodeURIComponent(field);
  const parts = path.split("/");
  if (path.length > 1024 || parts.length < 2 || parts.length > 32 ||
      parts.some(part => !part || part === "." || part === ".." || Buffer.byteLength(part) > 255 ||
        /[<>:"\\|?*\u0000-\u001f\u007f]|[ .]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error("Invalid folder attachment path");
  }
  return parts;
}

export async function unpackFolderBundle(bundle: string, destination: string, totalSize: number) {
  const source = await open(bundle, "r");
  let staging: string | undefined;
  try {
    const readExact = async (buffer: Buffer, position: number) => {
      let received = 0;
      while (received < buffer.length) {
        const { bytesRead } = await source.read(buffer, received, buffer.length - received, position + received);
        if (!bytesRead) throw new Error("Incomplete folder bundle");
        received += bytesRead;
      }
    };
    const prefix = Buffer.alloc(4);
    await readExact(prefix, 0);
    const manifestSize = prefix.readUInt32BE();
    if (!manifestSize || manifestSize > folderManifestMaxBytes || manifestSize + 4 > totalSize)
      throw new Error("Invalid folder manifest size");
    const manifest = Buffer.alloc(manifestSize);
    await readExact(manifest, 4);
    const entries = JSON.parse(manifest.toString("utf8"));
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > folderAttachmentMaxFiles)
      throw new Error("Invalid folder manifest");
    const seen = new Set<string>();
    let bytes = 0;
    const files = entries.map(entry => {
      if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.size !== "number" ||
          !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error("Invalid folder entry");
      const parts = folderPath(encodeURIComponent(entry.path));
      if (parts[0] !== basename(destination)) throw new Error("Choose one folder");
      const key = parts.join("/").toLowerCase();
      if (seen.has(key)) throw new Error("Duplicate folder entry");
      seen.add(key);
      bytes += entry.size;
      return { parts, size: entry.size };
    });
    if (bytes > folderAttachmentMaxBytes || bytes + manifestSize + 4 !== totalSize)
      throw new Error("Invalid folder bundle size");
    await ensureUploadSpace(dirname(destination), bytes);
    staging = await mkdtemp(join(dirname(destination), ".extract-"));
    let position = 4 + manifestSize;
    const buffer = Buffer.alloc(64 * 1024);
    for (const { parts, size } of files) {
      const parent = join(staging, ...parts.slice(0, -1));
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const output = await open(join(parent, parts.at(-1)!), "wx", 0o600);
      try {
        let remaining = size;
        while (remaining > 0) {
          const chunk = buffer.subarray(0, Math.min(buffer.length, remaining));
          await readExact(chunk, position);
          await output.writeFile(chunk);
          position += chunk.length;
          remaining -= chunk.length;
        }
      } finally { await output.close(); }
    }
    await rename(join(staging, basename(destination)), destination);
  } finally {
    await source.close();
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export async function saveFolderAttachment(req: IncomingMessage, attachmentRoot: string) {
  const contentType = req.headers["content-type"];
  if (!contentType?.startsWith("multipart/form-data;")) throw new Error("Expected a folder upload");
  const maxBodyBytes = folderAttachmentMaxBytes + 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      req.resume();
      throw new Error("Folder attachments must be 25 MB or smaller");
    }
    chunks.push(chunk);
  }
  const form = await new Response(Buffer.concat(chunks, size), {
    headers: { "content-type": contentType },
  }).formData();
  const files: { parts: string[]; file: File }[] = [];
  let totalBytes = 0;
  for (const [field, file] of form) {
    if (typeof file === "string") throw new Error("Expected a folder file");
    const parts = folderPath(field);
    if (files.length && parts[0] !== files[0].parts[0]) throw new Error("Choose one folder");
    files.push({ parts, file });
    totalBytes += file.size;
    if (files.length > folderAttachmentMaxFiles || totalBytes > folderAttachmentMaxBytes)
      throw new Error("Folder attachments support up to 200 files and 25 MB total");
  }
  if (!files.length) throw new Error("Choose a folder containing files");

  await mkdir(attachmentRoot, { recursive: true, mode: 0o700 });
  if (!(await lstat(attachmentRoot)).isDirectory()) throw new Error("Upload directory is unavailable");
  await ensureUploadSpace(attachmentRoot, totalBytes);
  const uploadDirectory = await mkdtemp(join(attachmentRoot, "attachment-"));
  try {
    for (const { parts, file } of files) {
      const parent = join(uploadDirectory, ...parts.slice(0, -1));
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await writeFile(join(parent, parts.at(-1)!), Buffer.from(await file.arrayBuffer()), { flag: "wx", mode: 0o600 });
    }
    const name = files[0].parts[0];
    return { path: join(uploadDirectory, name), name };
  } catch (error) {
    await rm(uploadDirectory, { recursive: true, force: true }).catch(() => {});
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw error;
    throw new Error("Could not save the folder attachment");
  }
}
