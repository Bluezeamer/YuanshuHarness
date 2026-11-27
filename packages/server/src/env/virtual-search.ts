// 虚拟主机（ys）上的 find / grep：路径是虚拟的、没有 shell 可跑，只能用环境原语遍历。
// 语义对齐 tools.ts 里的 globScript / grepScript（跳过 .git 与 node_modules、不跟随符号链接）。
import path from "node:path";
import type { DirEntry, ExecEnv } from "./types.js";

const posix = path.posix;

const SKIP_DIRS = new Set([".git", "node_modules"]);
// 单次遍历上限：虚拟树都不大（文档、技能、附件），超过说明搜得太宽
const MAX_ENTRIES = 20000;
// grep 只读文本：太大的文件与含 NUL 的文件跳过
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

/** 深度优先列出 dir 之下的条目（目录与文件，不含 dir 自己）；符号链接不进也不报，读不了的子目录跳过。 */
async function* walk(
  env: ExecEnv,
  dir: string,
  budget = { left: MAX_ENTRIES },
  top = true,
): AsyncGenerator<{ path: string; isDirectory: boolean }> {
  let entries: DirEntry[];
  try {
    entries = await env.readdir(dir);
  } catch (err) {
    if (top) throw err;
    return;
  }
  for (const e of entries) {
    if (e.isSymlink || SKIP_DIRS.has(e.name)) continue;
    if (budget.left-- <= 0) return;
    const p = posix.join(dir, e.name);
    yield { path: p, isDirectory: e.isDirectory };
    if (e.isDirectory) yield* walk(env, p, budget, false);
  }
}

/** glob → 正则：`*` `**` `?` `[..]` `{a,b}`，整串匹配。 */
function globRegExp(glob: string): RegExp {
  let re = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      depth++;
      re += "(?:";
    } else if (c === "}" && depth > 0) {
      depth--;
      re += ")";
    } else if (c === "," && depth > 0) re += "|";
    else if (c === "[" && glob.indexOf("]", i + 1) > i) {
      const end = glob.indexOf("]", i + 1);
      re += glob.slice(i, end + 1).replace(/^\[!/, "[^");
      i = end;
    } else re += c.replace(/[.+^$()|\\\][{}]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** 不含 `/` 的模式只比名字，含 `/` 的比相对 dir 的路径；与 globScript 一致。 */
function globMatcher(pattern: string): (rel: string) => boolean {
  if (!pattern.includes("/")) {
    const re = globRegExp(pattern);
    return (rel) => re.test(posix.basename(rel));
  }
  const anchored = pattern.startsWith("/") || pattern.startsWith("**/");
  const re = globRegExp(
    anchored ? pattern.replace(/^\//, "") : `**/${pattern}`,
  );
  return (rel) => re.test(rel);
}

/** find：返回匹配的绝对（虚拟）路径，最多 limit 条。 */
export async function virtualGlob(
  env: ExecEnv,
  pattern: string,
  dir: string,
  limit: number,
): Promise<string[]> {
  const match = globMatcher(pattern);
  const found: string[] = [];
  for await (const e of walk(env, dir)) {
    if (!match(posix.relative(dir, e.path))) continue;
    found.push(e.path);
    if (found.length >= limit) break;
  }
  return found;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** grep：search 可以是文件或目录；最多收 limit 条（调用方多要一条来判断是否到顶）。 */
export async function virtualGrep(
  env: ExecEnv,
  search: string,
  input: {
    pattern: string;
    ignoreCase?: boolean;
    literal?: boolean;
    glob?: string;
  },
  limit: number,
): Promise<GrepMatch[]> {
  const re = new RegExp(
    input.literal ? escapeRegExp(input.pattern) : input.pattern,
    input.ignoreCase ? "i" : "",
  );
  const globOk = input.glob ? globMatcher(input.glob) : () => true;
  const st = await env.stat(search);
  const files = async function* () {
    if (!st?.isDirectory) yield search;
    else
      for await (const e of walk(env, search))
        if (!e.isDirectory && globOk(posix.relative(search, e.path)))
          yield e.path;
  };
  const found: GrepMatch[] = [];
  for await (const file of files()) {
    // 遍历到的文件读不了就跳过（与 rg 一致）；用户点名的那一个读不了要如实报错
    let bytes: Buffer;
    try {
      if (((await env.stat(file))?.size ?? 0) > MAX_FILE_BYTES) continue;
      bytes = await env.readFile(file);
    } catch (err) {
      if (file === search) throw err;
      continue;
    }
    if (bytes.subarray(0, 8192).includes(0)) continue;
    const lines = bytes.toString("utf8").split("\n");
    for (const [i, text] of lines.entries()) {
      if (!re.test(text)) continue;
      found.push({ file, line: i + 1, text: text.replace(/\r$/, "") });
      if (found.length >= limit) return found;
    }
  }
  return found;
}
