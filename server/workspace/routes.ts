import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJsonBody, sendError, sendJson } from "../web/http";
import { searchWorkspaceFiles } from "./file-search.ts";
import { resolveLocalFile } from "./file-service.ts";
import { resolveLocalImage } from "./image-service.ts";
import { createImageThumbnails } from "./image-thumbnail.ts";
import { attachmentName, createResumableUpload } from "./resumable-upload";
import { maxAttachmentBytes } from "../../shared/file-upload";
import { listFolders } from "./folder-service.ts";
import { cloneRepository } from "./clone";
import { saveFolderAttachment } from "./folder-attachment.ts";
import { readWorkspaceContext } from "./workspace-context.ts";
import type { createWorkspaces } from "./workspaces";
import { ensureUploadSpace } from './storage-capacity';

function encodeContentDispositionFilename(filename: string) {
  return encodeURIComponent(filename).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && end < size
    ? { start, end } : null;
}

export function workspaceRoutes(workspaces: ReturnType<typeof createWorkspaces>, home: string, attachmentRoot: string,
  lifecycle?: ReturnType<typeof import('./attachment-lifecycle').createAttachmentLifecycle>, thumbnail = createImageThumbnails()) {
  const browseRoots = workspaces.roots;
  const uploadChunk = lifecycle && createResumableUpload(attachmentRoot, lifecycle);

  async function upload(req: IncomingMessage, res: ServerResponse, url: URL) {
    const reply = (status: number, payload: object) => sendJson(res, status, payload, { allow: "POST" });
    if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
    if (req.headers["content-type"] !== "application/octet-stream") {
      return reply(415, { error: "Expected a binary file upload" });
    }
    const maxBytes = maxAttachmentBytes;
    const name = attachmentName(url.searchParams.get("name") || "");
    if (!name) {
      return reply(400, { error: "Invalid file name" });
    }
    if (Number(req.headers["content-length"]) > maxBytes) {
      req.resume();
      return reply(413, { error: "Files must be 25 MB or smaller" });
    }
    let directory: string | undefined;
    let saved = false;
    try {
      const root = attachmentRoot;
      await mkdir(root, { recursive: true, mode: 0o700 });
      if (!(await lstat(root)).isDirectory()) throw new Error("Upload directory is unavailable");
      await ensureUploadSpace(root, Number(req.headers['content-length']));
      directory = await mkdtemp(join(root, "attachment-"));
      const path = join(directory, name);
      const file = await open(path, "wx", 0o600);
      try {
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > maxBytes) {
            req.resume();
            return reply(413, { error: "Files must be 25 MB or smaller" });
          }
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
      if (!req.complete) throw new Error("Upload was interrupted");
      if (url.searchParams.get('draft') === '1') lifecycle?.register(path);
      saved = true;
      reply(201, { path });
    } catch (error) {
      const full = (error as NodeJS.ErrnoException).code === 'ENOSPC';
      if (!res.destroyed) reply(full ? 507 : 500, { error: full ? 'Server disk is full. Free space and retry.' : "Could not save the attachment" });
    } finally {
      if (directory && !saved) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function download(req: IncomingMessage, res: ServerResponse, url: URL, preview: boolean) {
    if (req.method !== "GET") return sendError(res, 405, "Method not allowed", { allow: "GET" });
    try {
      const requested = url.searchParams.get("cwd");
      const attachmentOnly = preview && !requested && !workspaces.defaultCwd;
      const cwd = attachmentOnly ? attachmentRoot : workspaces.directory(requested ?? undefined);
      const allowedRoots = attachmentOnly ? [attachmentRoot] : workspaces.fixedProject ? browseRoots : [cwd];
      const path = url.searchParams.get("path");
      const file = preview
        ? resolveLocalImage(path, { cwd, home, allowedRoots: [...allowedRoots, attachmentRoot] })
        : resolveLocalFile(path, { cwd, home, allowedRoots });
      if (preview && "contentType" in file && url.searchParams.get("thumbnail") === "1" && !req.headers.range) {
        const image = await thumbnail(file as ReturnType<typeof resolveLocalImage>);
        if (res.destroyed) return;
        if (image) {
          res.setHeader("content-length", image.length);
          res.writeHead(200, {
            "content-type": "image/webp",
            "cache-control": "private, max-age=60",
            "cross-origin-resource-policy": "same-origin",
            "x-content-type-options": "nosniff",
          });
          res.end(image);
          return;
        }
      }
      const filename = "filename*=UTF-8''" + encodeContentDispositionFilename(file.filename);
      const lastModified = file.mtime.toUTCString();
      let range = null;
      if (req.headers.range && (!req.headers["if-range"] || req.headers["if-range"] === lastModified)) {
        range = byteRange(req.headers.range, file.size);
        if (!range) return sendError(res, 416, "Invalid byte range", { "content-range": "bytes */" + file.size });
      }
      const length = range ? range.end - range.start + 1 : file.size;
      res.setHeader("content-length", String(length));
      res.writeHead(range ? 206 : 200, {
        "content-type": "contentType" in file && typeof file.contentType === "string" ? file.contentType : "application/octet-stream",
        "accept-ranges": "bytes",
        "last-modified": lastModified,
        ...(range ? { "content-range": `bytes ${range.start}-${range.end}/${file.size}` } : {}),
        "content-disposition": (preview ? "inline; " : 'attachment; filename="download"; ') + filename,
        "cache-control": preview ? "private, max-age=60" : "no-store",
        "cross-origin-resource-policy": "same-origin",
        "x-content-type-options": "nosniff",
      });
      const stream = createReadStream(file.path, range ?? undefined);
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
    } catch {
      sendError(res, 404, preview ? "Image unavailable" : "File unavailable");
    }
  }

  async function folders(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (req.method === "POST") {
      if (workspaces.fixedProject) throw new Error("Project switching is unavailable for this instance");
      const { parent, name, repository } = await readJsonBody(req, 4096);
      if (typeof parent !== "string" || typeof name !== "string" || name.length > 128 ||
        !name.trim() || name !== name.trim() || name.startsWith(".") || /[<>:"/\\|?*\u0000-\u001f]/.test(name)) {
        throw new Error("Invalid folder name");
      }
      const path = join(workspaces.browseDirectory(parent), name);
      if (!workspaces.canSelect(path)) throw new Error("Choose a project folder inside this directory");
      if (repository !== undefined) await cloneRepository(repository, path);
      else await mkdir(path);
      return sendJson(res, 201, { path });
    }
    const workspaceRoot = url.searchParams.get("workspaceRoot");
    const roots = workspaceRoot ? [workspaces.directory(workspaceRoot)] : browseRoots;
    const path = workspaces.browseDirectory(url.searchParams.get("path") || workspaceRoot || undefined, roots);
    const listing = await listFolders(path, roots, { includeFiles: Boolean(workspaceRoot) });
    listing.folders = listing.folders.filter(folder => workspaces.canBrowse(folder.path));
    const offset = Math.max(0, Math.min(1_000_000, Math.floor(Number(url.searchParams.get("offset")) || 0)));
    const limit = Math.max(1, Math.min(500, Math.floor(Number(url.searchParams.get("limit")) || 200)));
    const folderCount = listing.folders.length;
    const total = folderCount + (listing.files?.length ?? 0);
    listing.folders = listing.folders.slice(offset, offset + limit);
    if (listing.files) listing.files = listing.files.slice(Math.max(0, offset - folderCount), Math.max(0, offset + limit - folderCount));
    const nextOffset = offset + limit < total ? offset + limit : null;
    const page = { ...listing, nextOffset };
    sendJson(res, 200, workspaceRoot ? page : {
      ...page, selectable: workspaces.canSelect(path),
      folders: listing.folders.map(folder => ({...folder, selectable: workspaces.canSelect(folder.path)})),
    });
  }

  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    try {
      switch (url.pathname) {
        case "/api/folders":
          await folders(req, res, url);
          break;
        case "/api/workspace/context": {
          const cwd = workspaces.directory(url.searchParams.get("cwd") ?? undefined);
          sendJson(res, 200, await readWorkspaceContext(cwd, [cwd]));
          break;
        }
        case "/api/files/search": {
          const cwd = workspaces.directory(url.searchParams.get("cwd") ?? undefined);
          const query = url.searchParams.get("query") || "";
          const items = await searchWorkspaceFiles(cwd, query, { allowedRoots: [cwd], limit: 30 });
          sendJson(res, 200, { cwd, query, items });
          break;
        }
        case "/api/files/upload":
          await upload(req, res, url);
          break;
        case "/api/files/upload-chunk":
          if (!uploadChunk) return sendError(res, 503, "Resumable uploads are unavailable");
          await uploadChunk(req, res, url);
          break;
        case "/api/files/upload-folder":
          if (req.method !== "POST") return sendError(res, 405, "Method not allowed", { allow: "POST" });
          {
            const result = await saveFolderAttachment(req, attachmentRoot);
            if (url.searchParams.get('draft') === '1') lifecycle?.register(result.path);
            sendJson(res, 201, result);
          }
          break;
        case '/api/files/draft': {
          if (req.method !== 'POST') return sendError(res, 405, 'Method not allowed', { allow: 'POST' });
          const { path, discarded } = await readJsonBody(req, 4096);
          lifecycle?.touch(path, discarded === true);
          sendJson(res, 200, { ok: true });
          break;
        }
        case "/api/files/download":
        case "/api/images/local":
          await download(req, res, url, url.pathname === "/api/images/local");
          break;
        default:
          return false;
      }
    } catch (error) {
      const full = (error as NodeJS.ErrnoException).code === 'ENOSPC';
      sendError(res, full ? 507 : 400, full ? 'Server disk is full. Free space and retry.' : error instanceof Error ? error.message : String(error));
    }
    return true;
  };
}
