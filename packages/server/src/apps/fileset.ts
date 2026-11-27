// 「哪些文件算应用」的唯一落点（docs/model/apps.md）：草稿根目录的 .gitignore（agent 写，登记时必需）与
// Server 的固定排除合并。同一个文件集决定登记时从草稿拷什么、进不进应用的 git 历史。
// 只读草稿根目录的那一个 .gitignore：嵌套的 .gitignore 不支持。
import ignore from "ignore";

/** Server 固定排除（gitignore 语法，写进 .git/info/exclude，也参与登记时的拷贝过滤）。 */
export const SERVER_EXCLUDES: readonly string[] = [
  // 根锚定：src/data/ 是合法源码，运行时数据只在应用根上的 data/
  "/data/",
  "node_modules/",
  ".venv/",
  "__pycache__/",
  ".env",
  ".env.*",
  // 示例文件是该分享的
  "!.env.example",
];

export interface FileSet {
  /** rel 是相对应用根的 posix 路径；目录传 isDirectory=true。.git 恒为 true。 */
  excluded(rel: string, isDirectory: boolean): boolean;
}

/** gitignore 为 null 表示没有 .gitignore（骨架里永远是文本，草稿里由调用方先检查）。 */
export function fileSetOf(
  gitignore: string | null,
  extra?: readonly string[],
): FileSet {
  const set = ignore().add([...SERVER_EXCLUDES]);
  if (extra !== undefined && extra.length > 0) set.add([...extra]);
  if (gitignore !== null) set.add(gitignore);
  return {
    // 目录要以 rel + "/" 去问：ignore 的目录规则（`dist/`）只匹配带斜杠的路径
    excluded: (rel, isDirectory) =>
      rel.split("/").includes(".git") ||
      set.ignores(isDirectory ? `${rel}/` : rel),
  };
}
