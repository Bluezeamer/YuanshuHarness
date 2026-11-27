// 脚本文件识别与哈希（docs/model/permission-rules.md §6）：`bash x.sh`、`python3 x.py`、
// `./run.sh` 这类命令的脚本文件要按内容哈希钉住，内容变了规则就不再命中。
import { createHash } from "node:crypto";
import path from "node:path";
import type { ExecEnv } from "../env/types.js";
import { type PathEnv, resolveTarget } from "./paths.js";

/** 脚本上限：超过按不可读处理。 */
export const SCRIPT_MAX_BYTES = 256 * 1024;
/** 交给审核模型的脚本内容上限（字符）。 */
const TEXT_MAX_CHARS = 8000;

/** 解释器：basename 在其中（或匹配 python / python3 / python3.11 这类版本后缀）的命令，其后的脚本文件才算脚本。 */
export const SCRIPT_INTERPRETERS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "ruby",
  "perl",
  "php",
]);

/** python3.11、python2 这类带版本后缀的写法。 */
const VERSIONED = /^python(\d+(\.\d+)*)?$/;
const isInterpreter = (w: string) =>
  SCRIPT_INTERPRETERS.has(w) || VERSIONED.test(w);

// 内联代码 / 模块 / 标准输入：-c、-e、-m、-p、-r 与单独的 `-`，以及含这些字母的合并短选项（-ec、-lc）。
const INLINE = /^-[a-zA-Z]*[cempr]/;

export interface ScriptRef {
  /** 解释器 basename；第一个词本身就是脚本时为 null。 */
  interpreter: string | null;
  /** 脚本词在 words 里的下标。 */
  at: number;
  /** 解析符号链接后的绝对路径。 */
  path: string;
  sha256: string;
  size: number;
  /** 文件内容的 UTF-8 文本（给审核模型看），最多取前 8000 个字符。 */
  text: string;
  /** 内容被截断了。 */
  truncated: boolean;
}

export type ScriptLookup =
  | { kind: "none" } // 不是「跑脚本文件」的命令
  | { kind: "script"; ref: ScriptRef }
  | { kind: "unreadable"; reason: string }; // 看起来是脚本命令，但读不到 / 太大 / 不是普通文件

export type ScriptEnv = Pick<
  ExecEnv,
  "id" | "kind" | "homedir" | "stat" | "lstat" | "realpath" | "readFile"
>;

// resolveTarget 只用到 stat/lstat/realpath/homedir，ScriptEnv 里没有 readdir（也不需要）。
const asPathEnv = (env: ScriptEnv) => env as unknown as PathEnv;

/** 读文件并算出内容摘要；读失败返回 null。 */
async function readScript(p: string, env: ScriptEnv): Promise<Buffer | null> {
  try {
    return await env.readFile(p);
  } catch {
    return null;
  }
}

function refOf(
  buf: Buffer,
  p: string,
  interpreter: string | null,
  at: number,
): ScriptRef {
  const full = buf.toString("utf8");
  return {
    interpreter,
    at,
    path: p,
    sha256: createHash("sha256").update(buf).digest("hex"),
    size: buf.length,
    text: full.slice(0, TEXT_MAX_CHARS),
    truncated: full.length > TEXT_MAX_CHARS,
  };
}

/** 解释器形态：从解析后的路径取脚本引用；读不到或太大返回 unreadable。 */
async function describe(
  p: string,
  interpreter: string | null,
  at: number,
  env: ScriptEnv,
): Promise<ScriptLookup> {
  const st = await env.stat(p);
  if (st === null || !st.isFile)
    return { kind: "unreadable", reason: "not a regular file" };
  if (st.size > SCRIPT_MAX_BYTES)
    return { kind: "unreadable", reason: "the file is too large" };
  const buf = await readScript(p, env);
  if (buf === null)
    return { kind: "unreadable", reason: "the file could not be read" };
  return { kind: "script", ref: refOf(buf, p, interpreter, at) };
}

/**
 * 定位命令要执行的脚本文件。
 * 解释器形态（`bash x.sh`）：非选项词里第一个是脚本；带内联代码/模块/标准输入的选项则不是脚本。
 * 第一个词本身就是路径（`./run.sh`）：只有普通文件才算脚本，其余交给普通命令规则。
 */
export async function lookupScript(
  words: readonly string[],
  cwd: string,
  env: ScriptEnv,
): Promise<ScriptLookup> {
  const first = words[0];
  if (first === undefined) return { kind: "none" };
  // ssh 环境是 posix；本机的 Windows 不在支持范围（与 paths.ts 同一套判断）。
  const name = path.posix.basename(first);

  if (isInterpreter(name)) {
    const args = words.slice(1);
    // 只看第一个非选项词之前的选项：之后的 -c、-p 是脚本自己的参数。
    let i = 0;
    while (i < args.length && (args[i] as string).startsWith("-")) {
      const a = args[i] as string;
      if (a === "-" || INLINE.test(a)) return { kind: "none" };
      i++;
    }
    const raw = args[i];
    if (raw === undefined) return { kind: "none" };
    const p = await resolveTarget(raw, cwd, asPathEnv(env));
    if (p === null)
      return {
        kind: "unreadable",
        reason: "the script path could not be resolved",
      };
    return describe(p, name, i + 1, env);
  }

  // 第一个词是路径才可能是脚本；不含 `/` 的是走 PATH 查找的命令。
  if (!first.includes("/")) return { kind: "none" };
  const p = await resolveTarget(first, cwd, asPathEnv(env));
  if (p === null) return { kind: "none" };
  const st = await env.stat(p);
  if (st === null || !st.isFile) return { kind: "none" };
  if (st.size > SCRIPT_MAX_BYTES) return { kind: "none" };
  const buf = await readScript(p, env);
  if (buf === null)
    return { kind: "unreadable", reason: "the file could not be read" };
  // 二进制（前 8000 字节里有 NUL）不当脚本。
  if (buf.subarray(0, TEXT_MAX_CHARS).includes(0)) return { kind: "none" };
  return { kind: "script", ref: refOf(buf, p, null, 0) };
}
