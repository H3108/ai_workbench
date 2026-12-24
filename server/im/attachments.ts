import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ImAttachment } from "./types";

const maxBytes = 25 * 1024 * 1024;
const imageExtensions = new Map([
  ["image/png", ".png"], ["image/jpeg", ".jpg"], ["image/gif", ".gif"],
  ["image/webp", ".webp"], ["image/bmp", ".bmp"], ["image/avif", ".avif"],
]);

export async function saveImAttachment(root: string, attachment: ImAttachment, response: Response) {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes)
    throw new Error("Attachment download failed");
  const mime = response.headers.get("content-type")?.split(";")[0];
  if (mime === "application/json" || mime === "text/html" || mime === "application/problem+json") {
    await response.body.cancel().catch(() => {});
    throw new Error("Attachment response invalid");
  }
  let name = basename(String(attachment.name).replaceAll("\\", "/")).replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").slice(0, 100);
  if (!name || name === "." || name === "..") name = "attachment";
  if (attachment.kind === "image") name = "image" + (imageExtensions.get(mime ?? "") ?? ".png");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(join(root, "im-attachment-"));
  const path = join(folder, name);
  const reader = response.body.getReader();
  let completed = false;
  try {
    const file = await open(path, "wx", 0o600);
    try {
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw new Error("Attachment is too large");
        await file.writeFile(value);
      }
      if (!size) throw new Error("Attachment is empty");
    } finally { await file.close(); }
    completed = true;
    return path;
  } finally {
    await reader.cancel().catch(() => {});
    if (!completed) await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
