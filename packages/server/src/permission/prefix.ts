// 前缀推导与校验（docs/model/permission-rules.md §5）：审核模型的建议或「整段词」兜底，
// 过四道闸后才可作为「记住」的前缀。纯函数：不做文件系统访问、不算哈希。
import { isBannedPrefix } from "./banned-prefixes.js";

export interface PrefixSegment {
  /** 这一段的词；有脚本的段，脚本那个词已换成解析后的绝对路径（调用方做）。 */
  words: readonly string[];
  /** 这一段里脚本词的下标；没有脚本为 undefined。 */
  scriptAt?: number;
}

export interface PrefixInput {
  /** 命令的全部段。 */
  segments: readonly PrefixSegment[];
  /** 审核模型建议的前缀（未经校验，类型未知）；没有就 undefined。 */
  suggested?: unknown;
  /** 不加任何新规则时，这一段是否已经放行（只读白名单、已有的规则）。 */
  allowed: (seg: PrefixSegment, index: number) => boolean;
}

const MAX_WORDS = 16;
// 与 bash.ts 的 strict 字面量规则同一批字符：变量、替换、通配符、花括号、`~`、`#` 都拒。
const NOT_LITERAL = /[$`*?[\]{}~#]/;

/** 候选是否全是可安全存成规则的词。 */
function literal(words: readonly string[]): boolean {
  return (
    words.length >= 1 &&
    words.length <= MAX_WORDS &&
    words.every((w) => w !== "" && !w.includes("\n") && !NOT_LITERAL.test(w))
  );
}

/** 覆盖所有 pending 段、且不放过脚本词。 */
function covers(
  candidate: readonly string[],
  segments: readonly PrefixSegment[],
  pending: readonly number[],
): boolean {
  return pending.every((i) => {
    const seg = segments[i] as PrefixSegment;
    // 前缀要覆盖到脚本那个词，否则 ["python3"] 一类会放行任意脚本。
    if (seg.scriptAt !== undefined && candidate.length <= seg.scriptAt)
      return false;
    // 逐词相等；段比前缀短时 undefined 不进等，自然不命中。
    return candidate.every((w, k) => w === seg.words[k]);
  });
}

/** 要写入的前缀；推导不出安全的前缀返回 null（此时界面不提供「记住」）。 */
export function derivePrefix(input: PrefixInput): string[] | null {
  const pending = input.segments.flatMap((seg, i) =>
    input.allowed(seg, i) ? [] : [i],
  );
  if (pending.length === 0) return null;
  const candidates: unknown[] = [];
  if (input.suggested !== undefined) candidates.push(input.suggested);
  // 兜底：只在一段要问时用整段词；多段都要问时一个前缀盖不住（§5 第 3 道闸）。
  if (pending.length === 1) {
    candidates.push(
      (input.segments[pending[0] as number] as PrefixSegment).words,
    );
  }
  for (const c of candidates) {
    if (!Array.isArray(c) || !c.every((w) => typeof w === "string")) continue;
    const words = c as string[];
    if (!literal(words) || isBannedPrefix(words)) continue;
    if (!covers(words, input.segments, pending)) continue;
    return [...words];
  }
  return null;
}
