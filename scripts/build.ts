import { resolve, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { brotliCompressSync, gzipSync, constants } from "node:zlib";
import { buildAuthBootstrap, buildBrowserBundle, buildWorkbenchBundle, validateAssets } from "../server/web/assets";

const root = resolve(import.meta.dir, "..");
const publicDir = resolve(root, "public");
const check = Bun.argv.includes("--check");
const outdir = check ? undefined : resolve(root, "dist");
const buildId = process.env.AI_WORKBENCH_RELEASE_ID || randomUUID();
const builtAt = new Date().toISOString();

validateAssets(publicDir);
const builds = [
  buildBrowserBundle(publicDir, outdir),
  buildWorkbenchBundle(publicDir, outdir),
  buildAuthBootstrap(publicDir, outdir),
  Bun.build({
    entrypoints: [resolve(root, "server/index.ts")],
    target: "bun",
    packages: "external",
    define: { WORKBENCH_PREBUILT: "true", WORKBENCH_BUILD_ID: JSON.stringify(buildId), WORKBENCH_BUILT_AT: JSON.stringify(builtAt) },
    naming: "server.js",
    outdir,
  }),
  // The PTY runs in a separate Node process next to the bundled server.
  Bun.build({
    entrypoints: [resolve(root, "server/terminal/terminal-worker.ts")],
    target: "node",
    packages: "external",
    outdir,
  }),
  Bun.build({ entrypoints: [resolve(root, 'server/operations/database-maintenance.ts')], target: 'bun', packages: 'external', outdir }),
];
if (check) {
  builds.push(Bun.build({
    entrypoints: ["dev.ts", "test-suite.ts"].map(file => resolve(import.meta.dir, file)),
    target: "bun",
  }));
}

const results = await Promise.all(builds);
for (const result of results) {
  if (!result.success) throw new AggregateError(result.logs, "Build failed");
  for (const file of result.outputs) console.log(file.path, file.size, "bytes");
}
if (outdir) {
  const chunks = results[0].outputs.map(file => basename(file.path)).filter(name => name !== "app.bundle.js");
  const manifest = resolve(outdir, "codex-chunks.json");
  const prior: string[] = await Bun.file(manifest).json().catch(() => []);
  const previous: string[] = await Bun.file(resolve(outdir, "codex-chunks-previous.json")).json().catch(() => []);
  const compatible = [...new Set([...prior, ...previous])].filter(name => /^codex-chunk-[\w-]+\.js$/.test(name) && !chunks.includes(name));
  await Bun.write(resolve(outdir, "codex-chunks-previous.json"), JSON.stringify(compatible.slice(0, 24)));
  const hashes: Record<string, string> = {};
  for (const output of results.slice(0, 3).flatMap(result => result.outputs)) {
    const name = basename(output.path);
    const body = Buffer.from(await output.arrayBuffer());
    hashes[name] = createHash("sha256").update(body).digest("hex");
    await Promise.all([
      Bun.write(resolve(outdir, name + ".br"), brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })),
      Bun.write(resolve(outdir, name + ".gz"), gzipSync(body, { level: 5 })),
    ]);
  }
  await Bun.write(resolve(outdir, "compressed-assets.json"), JSON.stringify(hashes));
  await Bun.write(manifest, JSON.stringify(chunks));
}
