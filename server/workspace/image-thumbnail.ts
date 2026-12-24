import type { resolveLocalImage } from "./image-service";
import { resourceLimits } from "../workbench/resource-limits";

type Source = ReturnType<typeof resolveLocalImage>;
const maxCacheBytes = resourceLimits.thumbnailBytes;
const maxCacheEntries = 64;

export function createImageThumbnails() {
  const cache = new Map<string, Buffer>();
  const pending = new Map<string, Promise<Buffer | null>>();
  let cachedBytes = 0;
  let library: Promise<typeof import("sharp").default> | undefined;

  async function generate(file: Source) {
    library ??= import("sharp").then(({ default: sharp }) => {
      const factory = sharp as unknown as typeof import("sharp").default;
      factory.cache(false);
      factory.concurrency(1);
      return factory;
    });
    try {
      const sharp = await library;
      const thumbnail = await sharp(file.path, { limitInputPixels: 32_000_000 })
        .rotate()
        .resize(640, 640, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 78 })
        .toBuffer();
      return thumbnail.length < file.size ? thumbnail : null;
    } catch {
      // Keep uncommon image formats and malformed inputs on the original preview path.
      return null;
    }
  }

  function thumbnail(file: Source): Promise<Buffer | null> {
    if (file.size < 64 * 1024) return Promise.resolve(null);
    const key = JSON.stringify([file.path, file.size, file.mtime.getTime()]);
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      return Promise.resolve(cached);
    }
    const existing = pending.get(key);
    if (existing) return existing;
    if (pending.size >= resourceLimits.thumbnailConcurrent) return Promise.resolve(null);
    const task = generate(file).then(result => {
      if (!result || result.length > maxCacheBytes) return result;
      cache.set(key, result);
      cachedBytes += result.length;
      while (cachedBytes > maxCacheBytes || cache.size > maxCacheEntries) {
        const first = cache.keys().next().value!;
        cachedBytes -= cache.get(first)!.length;
        cache.delete(first);
      }
      return result;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  return Object.assign(thumbnail, { trim() { cache.clear(); cachedBytes = 0; } });
}
