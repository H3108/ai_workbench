import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  openSync,
  readSync,
  closeSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";

const files = ["accounts/accounts.sqlite", "im/im.sqlite", "schedules.sqlite", "submissions.sqlite", "attachments.sqlite", "runtime.sqlite"];
const manifest = "checksums.json";
function checksum(path: string) {
  if (!lstatSync(path).isFile()) throw new Error("Expected a regular SQLite file");
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    if (rows.length !== 1 || rows[0].integrity_check !== "ok") throw new Error("SQLite integrity check failed");
  } finally {
    db.close();
  }
  return fileChecksum(path);
}

function fileChecksum(path: string) {
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256"),
      chunk = Buffer.allocUnsafe(65536);
    let size: number;
    while ((size = readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, size));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

export function verifySnapshot(dir: string) {
  const sums = JSON.parse(readFileSync(join(dir, manifest), "utf8"));
  if (!sums["im/im.sqlite"]) throw new Error("Snapshot checksum missing");
  for (const file of files) {
    if (!sums[file] && !existsSync(join(dir, file))) continue;
    if (sums[file] !== checksum(join(dir, file))) throw new Error("Snapshot checksum mismatch: " + file);
  }
}

function construct(dest: string, run: (tmp: string) => void) {
  if (existsSync(dest)) throw new Error("Destination already exists. Use a new directory.");
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(dirname(dest), ".awb-staging-"));
  try {
    for (const file of files) mkdirSync(dirname(join(tmp, file)), { recursive: true, mode: 0o700 });
    run(tmp);
    renameSync(tmp, dest);
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

export function backup(state: string, root: string, now = new Date()) {
  const dest = join(root, "awb-" + now.toISOString().replaceAll(":", "-"));
  construct(dest, (tmp) => {
    const sums: Record<string, string> = {};
    for (const file of files) {
      const source = join(state, file);
      if (file !== "im/im.sqlite" && !existsSync(source)) continue;
      if (!lstatSync(source).isFile()) throw new Error("Invalid source database");
      const db = new Database(source, { readonly: true });
      const target = join(tmp, file);
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.query("VACUUM INTO ?").run(target);
      } finally {
        db.close();
      }
      chmodSync(target, 0o600);
      sums[file] = checksum(target);
    }
    writeFileSync(join(tmp, manifest), JSON.stringify(sums), { mode: 0o600 });
    verifySnapshot(tmp);
  });
  return dest;
}

export function restore(snapshot: string, dest: string) {
  verifySnapshot(snapshot);
  construct(dest, (tmp) => {
    const sums = JSON.parse(readFileSync(join(snapshot, manifest), "utf8"));
    for (const file of files) {
      if (!sums[file]) continue;
      const out = join(tmp, file);
      copyFileSync(join(snapshot, file), out);
      chmodSync(out, 0o600);
      if (checksum(out) !== sums[file]) throw new Error("Restored data does not match snapshot");
    }
  });
}

const instanceArchive = "instance.tar.gz";
const instanceChecksum = "instance.sha256";

function tar(args: string[], input?: string) {
  if (process.platform !== "linux") throw new Error("Instance archives use GNU tar on Linux");
  const result = spawnSync("tar", args, { input, stdio: ["pipe", "ignore", "inherit"] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Instance archive command failed");
}

function inside(root: string, path: string) {
  const child = relative(root, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep));
}

export function backupInstance(state: string, root: string, environment: string, extras: string[], now = new Date()) {
  if (!lstatSync(state).isDirectory() || !lstatSync(environment).isFile())
    throw new Error("Expected the instance state directory and a regular service environment file");
  const sources = [...new Set([state, environment, ...extras].map(source => {
    if (!isAbsolute(source)) throw new Error("Instance backup sources must be absolute paths");
    const canonical = realpathSync(source);
    if (canonical === "/") throw new Error("Specify instance or project paths, not the system root");
    return canonical;
  }))];
  const selected = sources.filter(source => !sources.some(other => other !== source && inside(other, source)));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const backupRoot = realpathSync(root);
  if (selected.some(source => inside(source, backupRoot)))
    throw new Error("Store the archive outside the paths being backed up");
  const dest = join(backupRoot, "awb-instance-" + now.toISOString().replaceAll(":", "-"));
  construct(dest, (tmp) => {
    const archive = join(tmp, instanceArchive);
    tar(["-czf", archive, "-C", "/", "--null", "--verbatim-files-from", "-T", "-"],
      selected.map(path => relative("/", path)).join("\0") + "\0");
    chmodSync(archive, 0o600);
    writeFileSync(join(tmp, instanceChecksum), fileChecksum(archive) + "\n", { mode: 0o600 });
    verifyInstance(tmp);
  });
  return dest;
}

export function verifyInstance(snapshot: string) {
  const archive = join(snapshot, instanceArchive);
  const checksumFile = join(snapshot, instanceChecksum);
  if (!lstatSync(archive).isFile() || !lstatSync(checksumFile).isFile())
    throw new Error("Expected a regular instance archive and checksum file");
  const expected = readFileSync(checksumFile, "utf8").trim();
  if (expected !== fileChecksum(archive)) throw new Error("Instance archive checksum mismatch");
  tar(["-tzf", archive]);
}

export function restoreInstance(snapshot: string, dest: string) {
  verifyInstance(snapshot);
  construct(dest, (tmp) => {
    const rootfs = join(tmp, "rootfs");
    mkdirSync(rootfs, { mode: 0o700 });
    tar(["-xzf", resolve(snapshot, instanceArchive), "-C", rootfs,
      "--keep-old-files", "--numeric-owner", "--same-permissions"]);
  });
}

// Only prune snapshots produced by this tool in the dedicated backup directory.
export function retain(root: string, count: number) {
  if (!Number.isInteger(count) || count < 1) throw new Error("Invalid retention");
  const names = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^awb-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z$/.test(d.name))
    .map((d) => d.name)
    .sort()
    .reverse();
  for (const name of names.slice(count)) {
    const dir = join(root, name);
    if (existsSync(join(dir, manifest))) rmSync(dir, { recursive: true });
  }
}
if (import.meta.main) {
  const [action, source, target, keep, ...extra] = Bun.argv.slice(2);
  if (action === "backup" && source && target) {
    const result = backup(resolve(source), resolve(target));
    console.log("Verified snapshot", result);
    if (keep) retain(resolve(target), Number(keep));
  } else if (action === "verify" && source) verifySnapshot(resolve(source));
  else if (action === "restore" && source && target) restore(resolve(source), resolve(target));
  else if (action === "instance-backup" && source && target && keep)
    console.log("Verified instance archive", backupInstance(resolve(source), resolve(target), resolve(keep), extra));
  else if (action === "instance-verify" && source) verifyInstance(resolve(source));
  else if (action === "instance-restore" && source && target) restoreInstance(resolve(source), resolve(target));
  else throw new Error("Use backup, verify, restore, instance-backup STATE DEST ENV [PATH ...], instance-verify SNAPSHOT, or instance-restore SNAPSHOT NEW_DIR");
}
