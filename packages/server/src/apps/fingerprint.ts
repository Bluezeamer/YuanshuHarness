// 源码指纹（docs/model/apps.md §2）：「要不要重建」「有没有未应用的改动」都以它为准。
// 范围是文件集（.gitignore ∪ Server 固定排除 ∪ extra）里除 docs/ 与 APP.md 之外的所有文件，
// 取（相对路径、大小、mtime）的哈希；只看本机，同步遍历，条目数有上限。
import { createHash } from "node:crypto";
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileSetOf } from "./fileset.js";
import { APP_FILE } from "./meta.js";

/** 与登记时的条目上限一致：超出的部分不算（只影响精度，不影响可用）。 */
const MAX_ENTRIES = 20000;

/** 只读应用根目录的那一个 .gitignore（与 fileset.ts 同一约定）；没有就当空。 */
function readGitignore(dir: string): string | null {
  try {
    return readFileSync(path.join(dir, ".gitignore"), "utf8");
  } catch {
    return null;
  }
}

const list = (dir: string): Dirent[] => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

export function sourceFingerprint(
  dir: string,
  extra?: readonly string[],
): string {
  const set = fileSetOf(readGitignore(dir), extra);
  const lines: string[] = [];
  let entries = 0;
  const walk = (abs: string, rel: string): void => {
    for (const e of list(abs)) {
      if (entries >= MAX_ENTRIES) return;
      const here = rel === "" ? e.name : `${rel}/${e.name}`;
      if (set.excluded(here, e.isDirectory())) continue;
      // 自述与文档不影响构建：改了不算未应用的改动
      if (here === "docs" || here === APP_FILE) continue;
      entries++;
      if (e.isDirectory()) {
        walk(path.join(abs, e.name), here);
        continue;
      }
      const st = statSync(path.join(abs, e.name), { throwIfNoEntry: false });
      if (st === undefined) continue;
      lines.push(`${here}\0${st.size}\0${Math.floor(st.mtimeMs)}`);
    }
  };
  walk(dir, "");
  lines.sort();
  const hash = createHash("sha1");
  for (const line of lines) hash.update(`${line}\n`);
  return hash.digest("hex");
}
