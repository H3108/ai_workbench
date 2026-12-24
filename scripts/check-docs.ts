import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const files = ["README.md", ...new Bun.Glob("docs/**/*.md").scanSync({ cwd: root })];
const commands = JSON.parse(read("package.json")).scripts;
const errors = new Set<string>();
let links = 0;

for (const file of files) {
  const text = read(file);
  for (const [, href] of text.matchAll(/\]\(([^\s)]+)\)/g)) {
    if (/^(?:[a-z]+:|#)/i.test(href)) continue;
    links++;
    const path = decodeURIComponent(href.split(/[?#]/)[0]);
    if (!existsSync(resolve(root, dirname(file), path))) errors.add(`${file} 缺少链接目标 ${path}`);
  }
  for (const [, command] of text.matchAll(/\bbun run ([\w:-]+)/g)) {
    if (!Object.hasOwn(commands, command)) errors.add(`${file} 引用了不存在的命令 ${command}`);
  }
  for (const [, path] of text.matchAll(/\b(?:bun|node) ((?:tests|scripts)\/[\w./-]+\.(?:mjs|ts))\b/g)) {
    if (!existsSync(resolve(root, path))) errors.add(`${file} 缺少脚本 ${path}`);
  }
}

const config = read("docs/configuration.md");
const template = read(".env.example");
for (const [, name] of template.matchAll(/^(?:#\s*)?([A-Z][A-Z_0-9]+)=/gm)) {
  if (!new RegExp(`\\b${name}\\b`).test(config)) errors.add(`配置文档缺少 ${name}`);
}
if (errors.size) {
  for (const error of errors) console.error(error);
  process.exitCode = 1;
} else {
  console.log(`已检查 ${files.length} 份文档、${links} 个本地链接、运行命令与配置模板。`);
}
