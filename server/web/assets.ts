import { readFileSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { createHash } from "node:crypto";
import { createAssetResponder } from "./asset-response";
import { resolveSafeRegularFile } from "../auth/server-security.ts";

// Keep the public URLs stable. Never expose a source directory as a static file tree.
const workbenchFiles = new Map([
  ["/design-tokens.css", "workbench/styles/design-tokens.css"],
  ["/account-navigation.js", "common/account-navigation.js"],
  ["/common/account-navigation.js", "common/account-navigation.js"],
  ["/errors.js", "common/errors.js"],
  ["/common/errors.js", "common/errors.js"],
  ["/confirm-dialog.js", "common/confirm-dialog.js"],
  ["/common/confirm-dialog.js", "common/confirm-dialog.js"],
  ["/form-validation.js", "common/form-validation.js"],
  ["/common/form-validation.js", "common/form-validation.js"],
  ["/schedule-request.js", "common/schedule-request.js"],
  ["/common/schedule-request.js", "common/schedule-request.js"],
  ...[
    "workbench.html",
    "workbench.css",
    "workbench.js",
    "workbench-view.js",
    "model-status.js",
    "desktop-connection.js",
    "clipboard.js",
    "account-session.js",
    "model-form.js",
    "request.js",
    "automation.js",
    "monitoring.js",
    "tasks.js",
    "task-paging.js",
    "operations.js",
    "operations.css",
    "diagnostics.js",
    "login.html",
    "login.css",
    "login.js",
    "account-access.js",
    "login-settings.js",
    "notifications.js",
    "im-settings.js",
    "im-conversations.js",
    "platforms.js",
    "im-groups.js",
  ].map((name) => ["/" + name, "workbench/" + name] as const),
]);
const loginFiles = new Map([
  ["/index.html", "codex/index.html"],
  ["/style.css", "codex/style.css"],
  ["/auth-bootstrap.js", "codex/auth-bootstrap.js"],
  ["/favicon.svg", "assets/favicon.svg"],
  ["/assets/workbench-logo.png", "assets/workbench-logo.png"],
  ["/i18n.js", "common/i18n.js"],
  ["/common/i18n.js", "common/i18n.js"],
  ["/common/i18n/zh-cn.js", "common/i18n/zh-cn.js"],
  ["/common/i18n/dom.js", "common/i18n/dom.js"],
  ["/i18n/zh-cn.js", "common/i18n/zh-cn.js"],
  ["/i18n/dom.js", "common/i18n/dom.js"],
  ["/codex-brand.js", "common/codex-brand.js"],
  ["/common/codex-brand.js", "common/codex-brand.js"],
]);
const publicFiles = new Map([
  ...workbenchFiles,
  ...loginFiles,
  ...[
    "codex-motion/local-context.json",
    "codex-motion/searching.json",
    "codex-motion/edit-files.json",
    "codex-motion/run-command.json",
  ].map((name) => ["/assets/" + name, "assets/" + name] as const),
]);

export function resolvePublicAsset(pathname: string, publicDir: string) {
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const file = publicFiles.get(path === "/" ? "/index.html" : path);
  return file ? resolveSafeRegularFile(publicDir, file.replace(/\.js$/, ".ts")) : null;
}

// Public script URLs stay stable. Compile standalone modules once at startup or
// on demand in watch mode, leaving their relative .js import URLs unchanged.
const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });
function readAsset(file: string) {
  // Inline the ordered local stylesheet manifest. Keep /style.css as a single request.
  if (basename(file) === "style.css") {
    const parts = readFileSync(file, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const match = /^@import "(styles\/[a-z-]+\.css)";$/.exec(line);
        const path = match && resolveSafeRegularFile(dirname(file), match[1]);
        if (!path) throw new Error("Invalid Codex stylesheet manifest");
        return readFileSync(path);
      });
    return Buffer.concat(parts);
  }
  if (file.endsWith(".ts")) return Buffer.from(transpiler.transformSync(readFileSync(file, "utf8")));
  return readFileSync(file);
}

export function validateAssets(publicDir: string) {
  for (const path of publicFiles.keys()) {
    const file = resolvePublicAsset(path, publicDir);
    if (!file) throw new Error("Missing public asset " + path);
    if (file.endsWith(".ts") || path === "/style.css") readAsset(file);
  }
}

export function buildBrowserBundle(publicDir: string, outdir?: string) {
  return Bun.build({
    entrypoints: [resolve(publicDir, "codex/app.ts")],
    target: "browser",
    naming: { entry: "app.bundle.js", chunk: "codex-chunk-[hash].js" },
    splitting: true,
    minify: true,
    outdir,
  });
}

export function buildWorkbenchBundle(publicDir: string, outdir?: string) {
  return Bun.build({
    entrypoints: [resolve(publicDir, "workbench/workbench.ts")],
    target: "browser",
    naming: "workbench.js",
    minify: true,
    outdir,
  });
}

export function buildAuthBootstrap(publicDir: string, outdir?: string) {
  return Bun.build({
    entrypoints: [resolve(publicDir, "codex/auth-bootstrap.ts")],
    target: "browser",
    naming: "auth-bootstrap.js",
    minify: true,
    outdir,
  });
}

declare const WORKBENCH_PREBUILT: boolean;
const chunkName = /^codex-chunk-[\w-]+\.js$/;

export async function createWebAssets(appRoot: string, watch: boolean) {
  const publicDir = resolve(appRoot, "public");
  const snapshots = new Map<string, Buffer>();
  const compressed = new Map<Buffer, Partial<Record<"br" | "gzip", Buffer>>>();
  const compatibleChunks = new Map<string, Buffer>();
  if (!watch) {
    const sources = new Map<string, Buffer>();
    for (const path of [...workbenchFiles.keys(), ...loginFiles.keys()]) {
      const file = resolvePublicAsset(path, publicDir);
      if (!file) throw new Error("Missing public asset " + path);
      let content = sources.get(file);
      if (!content) {
        content = readAsset(file);
        sources.set(file, content);
      }
      snapshots.set(path, content);
    }
    // Reduce startup connections through the proxy without changing standalone module URLs.
    if (typeof WORKBENCH_PREBUILT !== "undefined" && WORKBENCH_PREBUILT) {
      snapshots.set("/workbench.js", readFileSync(resolve(appRoot, "dist/workbench.js")));
      snapshots.set("/auth-bootstrap.js", readFileSync(resolve(appRoot, "dist/auth-bootstrap.js")));
      snapshots.set("/app.bundle.js", readFileSync(resolve(appRoot, "dist/app.bundle.js")));
      const chunks: string[] = JSON.parse(readFileSync(resolve(appRoot, "dist/codex-chunks.json"), "utf8"));
      for (const name of chunks) {
        if (!chunkName.test(name)) throw new Error("Invalid Codex chunk name");
        snapshots.set("/" + name, readFileSync(resolve(appRoot, "dist", name)));
      }
      try {
        const previous: string[] = JSON.parse(readFileSync(resolve(appRoot, "dist/codex-chunks-previous.json"), "utf8"));
        for (const name of previous.slice(0, 24)) {
          if (!chunkName.test(name) || snapshots.has("/" + name)) continue;
          const file = resolveSafeRegularFile(resolve(appRoot, "dist"), name);
          if (file) compatibleChunks.set("/" + name, readFileSync(file));
        }
      } catch { /* Older deployments may not contain compatible chunks. */ }
      try {
        const hashes = JSON.parse(readFileSync(resolve(appRoot, "dist/compressed-assets.json"), "utf8"));
        for (const [path, body] of snapshots) {
          const name = path.slice(1);
          if (hashes[name] !== createHash("sha256").update(body).digest("hex")) continue;
          const variants: Partial<Record<"br" | "gzip", Buffer>> = {};
          for (const [encoding, extension] of [["br", ".br"], ["gzip", ".gz"]] as const) {
            const file = resolveSafeRegularFile(resolve(appRoot, "dist"), name + extension);
            if (file) variants[encoding] = readFileSync(file);
          }
          compressed.set(body, variants);
        }
      } catch { /* Fall back to on-demand compression. */ }
    } else {
      const workbench = await buildWorkbenchBundle(publicDir);
      if (!workbench.success || !workbench.outputs[0])
        throw new AggregateError(workbench.logs, "Workbench build failed");
      snapshots.set("/workbench.js", Buffer.from(await workbench.outputs[0].arrayBuffer()));
      const bootstrap = await buildAuthBootstrap(publicDir);
      if (!bootstrap.success || !bootstrap.outputs[0]) throw new AggregateError(bootstrap.logs, "Bootstrap build failed");
      snapshots.set("/auth-bootstrap.js", Buffer.from(await bootstrap.outputs[0].arrayBuffer()));
      const bundle = await buildBrowserBundle(publicDir);
      if (!bundle.success || !bundle.outputs[0]) throw new AggregateError(bundle.logs, "Frontend build failed");
      for (const output of bundle.outputs)
        snapshots.set("/" + basename(output.path), Buffer.from(await output.arrayBuffer()));
    }
    for (const path of publicFiles.keys()) {
      if (snapshots.has(path)) continue;
      const file = resolvePublicAsset(path, publicDir);
      if (file) snapshots.set(path, readAsset(file));
    }
  }

  function read(path: string) {
    const snapshot = snapshots.get(path) ?? compatibleChunks.get(path);
    if (snapshot) return snapshot;
    const file =
      watch && (path === "/app.bundle.js" || chunkName.test(path.slice(1)))
        ? resolveSafeRegularFile(resolve(appRoot, "dist/dev"), path.slice(1))
        : resolvePublicAsset(path, publicDir);
    return file ? readAsset(file) : null;
  }
  function shellStyles() {
    return Buffer.concat(["/design-tokens.css", "/workbench.css", "/operations.css"].map(path => read(path)!));
  }
  const styles = watch ? null : shellStyles();
  if (styles) snapshots.set("/workbench-shell.css", styles);
  const hash = createHash("sha256");
  for (const [path, body] of [...snapshots].sort(([a], [b]) => a.localeCompare(b))) hash.update(path).update(body);
  const version = watch ? null : hash.digest("hex").slice(0, 20);
  if (version) {
    for (const path of ["/workbench.html", "/login.html", "/index.html"]) {
      const body = snapshots.get(path)!;
      const html = body.toString("utf8").replace(/\b(src|href)="(\/[^"?#]+)"/g, (match, attribute, url) =>
        snapshots.has(url) && !url.endsWith(".html") ? `${attribute}="${url}?v=${version}"` : match);
      snapshots.set(path, Buffer.from(html));
    }
  }
  const authorizedIndex = version ? Buffer.from(snapshots.get("/index.html")!.toString("utf8")
    .replace("</head>", `<link rel="modulepreload" href="/app.bundle.js?v=${version}">\n</head>`)) : null;

  return {
    read,
    authorizedIndex: () => authorizedIndex ?? read("/index.html"),
    respond: createAssetResponder(version, compressed),
    workbench(path: string) {
      if (path === "/workbench-shell.css") return styles ?? shellStyles();
      return workbenchFiles.has(path) ? read(path) : null;
    },
    login: (path: string) => (loginFiles.has(path) ? read(path) : null),
  };
}
