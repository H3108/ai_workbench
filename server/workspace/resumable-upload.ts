import type { IncomingMessage, ServerResponse } from "node:http";
import { lstat, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { createAttachmentLifecycle } from "./attachment-lifecycle";
import { maxAttachmentBytes, uploadChunkBytes } from "../../shared/file-upload";
import { folderBundleMaxBytes } from "../../shared/folder-attachment";
import { unpackFolderBundle } from "./folder-attachment";
import { sendJson } from "../web/http";
import { ensureUploadSpace } from './storage-capacity';

export function attachmentName(value: string) {
  const name = basename(value.replaceAll("\\", "/")).replace(/[\u0000-\u001f\u007f]/g, "_");
  return name && name !== "." && name !== ".." && Buffer.byteLength(name) <= 255 ? name : null;
}

async function regularFileSize(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error("Invalid upload file");
    return info.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function createResumableUpload(root: string, lifecycle: ReturnType<typeof createAttachmentLifecycle>) {
  const active = new Set<string>();
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const reply = (status: number, data: object) => sendJson(res, status, data, { allow: "GET, POST" });
    const id = url.searchParams.get("id") || "";
    const name = attachmentName(url.searchParams.get("name") || "");
    const size = Number(url.searchParams.get("size"));
    const kind = url.searchParams.get("kind") === "folder" ? "folder" : "file";
    const offset = Number(url.searchParams.get("offset"));
    const statusOnly = req.method === "GET";
    if (!statusOnly && req.method !== "POST") return reply(405, { error: "Method not allowed" });
    if (!/^[a-f0-9]{32}$/.test(id) || !name ||
        !Number.isSafeInteger(size) || size <= 0 || size > (kind === "folder" ? folderBundleMaxBytes : maxAttachmentBytes) ||
        (!statusOnly && (!Number.isSafeInteger(offset) || offset < 0 || offset >= size))) {
      req.resume();
      return reply(400, { error: "Invalid upload session" });
    }
    if (!statusOnly && req.headers["content-type"] !== "application/octet-stream") {
      req.resume();
      return reply(415, { error: "Expected a binary file upload" });
    }
    if (active.has(id)) {
      req.resume();
      return reply(409, { retry: true });
    }
    if (active.size >= 4) {
      req.resume();
      return reply(503, { retry: true });
    }
    active.add(id);
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      const limit = Math.min(uploadChunkBytes, size - offset);
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > limit) {
          req.resume();
          return reply(413, { error: "Upload chunk is too large" });
        }
        chunks.push(chunk);
      }
      if (!statusOnly && (!req.complete || !length)) return reply(400, { error: "Incomplete upload chunk" });
      let session = lifecycle.upload(id);
      if (!session) {
        if (statusOnly) return reply(200, { offset: 0 });
        if (offset) return reply(409, { offset: 0 });
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (!(await lstat(root)).isDirectory()) throw new Error("Upload directory is unavailable");
        const directory = await mkdtemp(join(root, "attachment-"));
        try {
          const path = join(directory, name);
          lifecycle.registerUpload(id, path, size, kind);
          session = { path, size, kind };
        } catch (error) {
          await rm(directory, { recursive: true, force: true });
          throw error;
        }
      }
      if (session.size !== size || session.kind !== kind || basename(session.path) !== name)
        return reply(409, { error: "Upload session does not match this file" });
      const path = session.path;
      const directory = dirname(path);
      if (dirname(directory) !== resolve(root) || !(await lstat(directory)).isDirectory())
        throw new Error("Upload directory is unavailable");
      const partial = join(directory, name === ".partial" ? ".partial-data" : ".partial");
      const completedSize = kind === "folder"
        ? await lstat(path).then(info => {
          if (!info.isDirectory()) throw new Error("Invalid folder upload");
          return size;
        }).catch(error => { if (error.code === "ENOENT") return null; throw error; })
        : await regularFileSize(path);
      if (completedSize !== null) {
        if (completedSize !== size) throw new Error("Invalid completed upload");
        if (kind === "folder") await rm(partial, { force: true });
        lifecycle.touch(path);
        return reply(200, { offset: size, path });
      }
      const current = await regularFileSize(partial) ?? 0;
      lifecycle.touch(path, true);
      if (current > size) throw new Error("Invalid upload offset");
      if (statusOnly && current < size) return reply(200, { offset: current });
      if (offset !== current && current !== size) return reply(409, { offset: current });
      let received = current;
      if (current < size) {
        await ensureUploadSpace(directory, length);
        const file = await open(partial, current === 0 ? "w" : "r+", 0o600);
        try {
          const data = Buffer.concat(chunks, length);
          while (received - current < length) {
            const written = await file.write(data, received - current, length - (received - current), received);
            if (!written.bytesWritten) throw new Error("Upload write failed");
            received += written.bytesWritten;
          }
        } finally {
          await file.close();
        }
      }
      if (received === size) {
        if (kind === "folder") {
          await unpackFolderBundle(partial, path, size);
          await rm(partial, { force: true });
        } else await rename(partial, path);
        lifecycle.touch(path);
        return reply(201, { offset: received, path });
      }
      return reply(200, { offset: received });
    } catch (error) {
      const full = (error as NodeJS.ErrnoException).code === 'ENOSPC';
      if (!res.destroyed && !res.headersSent) reply(full ? 507 : 500, { retry: !full, error: full ? 'Server disk is full. Free space and retry.' : "Could not save the upload chunk" });
    } finally {
      active.delete(id);
    }
  };
}
