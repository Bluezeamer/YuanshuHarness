// 新建应用的骨架（app_create）：Server 生成的最小文件集，agent 就地在 ys:/apps/<名>/ 里接着写。
// 纯函数：相对路径 → 内容；写盘与仓库由 apps/service.ts 负责。
import { MANIFEST_FILE } from "./manifest.js";
import { APP_FILE } from "./meta.js";
import type { AppKind } from "./types.js";

const appMd = (name: string, description: string): string =>
  [
    "---",
    `name: ${name}`,
    // 带引号：描述里常有 `: ` 或以 `-` 开头，裸写会让 front matter 解析不了
    `description: ${JSON.stringify(description.replaceAll("\n", " "))}`,
    "---",
    "",
    `# ${name}`,
    "",
    `${description} — say what this app is for in one or two sentences.`,
    "",
    "## Index",
    "",
    "Put the details in `docs/` and list them here, one line each (how it is built, where the data comes from,",
    "what the settings mean). Keep this file short: it is what people and later sessions read first.",
    "",
  ].join("\n");

const appYaml = (type: AppKind): string =>
  type === "dynamic"
    ? "type: dynamic\ndynamic:\n  start: node server.js\n"
    : "type: static\n";

const gitignore = (): string =>
  [
    "# The Server already excludes data/, node_modules/, .venv/, __pycache__/ and .env* for you.",
    "# List everything else that must not be copied at registration or recorded in git:",
    "# build outputs, caches, local configuration and anything private.",
    "",
  ].join("\n");

const page = (name: string): string =>
  [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `    <title>${name}</title>`,
    "  </head>",
    "  <body>",
    `    <h1>${name}</h1>`,
    "    <p>Not written yet.</p>",
    "  </body>",
    "</html>",
    "",
  ].join("\n");

/** 骨架文件（相对路径 → 内容）。static 多一个占位页，dynamic 的 app.yaml 已经写了 start。 */
export function skeletonFiles(d: {
  name: string;
  description: string;
  type: AppKind;
}): Record<string, string> {
  const files: Record<string, string> = {
    [APP_FILE]: appMd(d.name, d.description),
    [MANIFEST_FILE]: appYaml(d.type),
    ".gitignore": gitignore(),
  };
  if (d.type === "static") files["public/index.html"] = page(d.name);
  return files;
}
