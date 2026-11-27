// 按词前缀的「记住」规则：形状、匹配、存取与显示（docs/model/permission-rules.md §4）。
// 规则只放行：命令某一段的词以规则前缀开头（逐词相等）才算被覆盖。

export interface CommandRule {
  /** 词列表前缀；至少 1 个词。 */
  prefix: readonly string[];
  /** 脚本规则：脚本内容的 SHA-256（64 位小写十六进制）。没有它的是普通前缀规则。 */
  sha256?: string;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
/** value 里可能是一个前缀（普通规则）或一个规则对象（脚本规则）。 */
const isPrefix = (v: unknown): v is readonly string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((w) => typeof w === "string" && w !== "");

/** 词列表前缀匹配：逐词相等（words 比 prefix 短时，缺的词是 undefined，自然不等）。 */
const prefixOf = (prefix: readonly string[], words: readonly string[]) =>
  prefix.every((w, i) => w === words[i]);

/**
 * words（规范化后的一段命令的词）以 rule.prefix 为前缀（逐词相等，words 不短于 prefix）才可能命中；
 * 规则带 sha256 时还要求 script 非 null 且哈希相等；规则不带 sha256 时不看 script。
 */
export function ruleMatches(
  rule: CommandRule,
  words: readonly string[],
  script: { sha256: string } | null,
): boolean {
  if (!prefixOf(rule.prefix, words)) return false;
  if (rule.sha256 === undefined) return true;
  return script !== null && script.sha256 === rule.sha256;
}

/** 存库的 value（TEXT）：普通规则存 JSON 数组，脚本规则存 JSON 对象。 */
export function serializeCommandRule(rule: CommandRule): string {
  return JSON.stringify(
    rule.sha256 === undefined
      ? rule.prefix
      : { prefix: rule.prefix, sha256: rule.sha256 },
  );
}

/** 反序列化：形状不对返回 null，不抛。 */
export function parseCommandRule(value: string): CommandRule | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (isPrefix(parsed)) return { prefix: parsed };
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as { prefix?: unknown; sha256?: unknown };
  if (!isPrefix(o.prefix) || typeof o.sha256 !== "string") return null;
  if (!SHA256_RE.test(o.sha256)) return null;
  return { prefix: o.prefix, sha256: o.sha256 };
}

/** 词里含空白时用单引号包起来（只用于展示）。 */
const quote = (w: string) => (/\s/.test(w) ? `'${w}'` : w);

/** 设置页的显示：普通规则 `git commit …`，脚本规则 `python3 /abs/x.py（内容已钉住）`。 */
export function describeCommandRule(rule: CommandRule): string {
  const words = rule.prefix.map(quote).join(" ");
  return rule.sha256 === undefined ? `${words} …` : `${words}（内容已钉住）`;
}
