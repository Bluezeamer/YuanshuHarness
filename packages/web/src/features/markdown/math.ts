// LaTeX 公式的前置处理（纯函数）。公式本身由 remark-math 解析（`$..$`、`$$..$$`）、rehype-katex 渲染（按需加载，见 useMath.ts）；
// 这里只补它不认的 `\(..\)` 与 `\[..\]`（模型常这么写）：改写成 `$ .. $` 与 `$$..$$` 再交给解析。
// **改写前后长度不变**（`\(` → `$ `、`\)` → ` $`、`\[`、`\]` → `$$`），原文偏移（复制为 Markdown 用的 data-md-s / e）才对得上；
// 围栏代码块、行内代码里的不动，没有配对的不动，跨空行的不动。

/** 文本里可能有公式：先便宜地筛一遍，没有就不必加载 KaTeX */
export const hasMath = (text: string): boolean => /\$|\\[([]/.test(text);

const FENCE = /^( {0,3})(`{3,}|~{3,})/;

/** 代码（围栏块、行内代码）的位置换成占位字符，其余原样；长度与换行都不变 */
function maskCode(text: string): string {
  const lines = text.split("\n");
  let open: { ch: string; len: number } | null = null;
  const out = lines.map((line) => {
    const m = FENCE.exec(line);
    if (open) {
      const close =
        m && m[2]?.[0] === open.ch && (m[2]?.length ?? 0) >= open.len;
      if (close && line.slice(m?.[0].length).trim() === "") open = null;
      return "\0".repeat(line.length);
    }
    if (m) {
      open = { ch: m[2]?.[0] ?? "`", len: m[2]?.length ?? 3 };
      return "\0".repeat(line.length);
    }
    return line;
  });
  return out
    .join("\n")
    .replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (s) =>
      s.replace(/[^\n]/g, "\0"),
    );
}

const BLANK_LINE = /\n[ \t]*\n/;

export function texDelimiters(text: string): string {
  if (!/\\[([]/.test(text)) return text;
  const masked = maskCode(text);
  const edits: [number, string][] = [];
  const pair = (re: RegExp, open: string, close: string) => {
    for (const m of masked.matchAll(re)) {
      if (BLANK_LINE.test(m[1] ?? "")) continue;
      const at = m.index ?? 0;
      edits.push([at, open], [at + m[0].length - 2, close]);
    }
  };
  pair(/(?<!\\)\\\(([\s\S]+?)(?<!\\)\\\)/g, "$ ", " $");
  pair(/(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\]/g, "$$", "$$");
  if (edits.length === 0) return text;
  let out = text;
  for (const [at, s] of edits) out = out.slice(0, at) + s + out.slice(at + 2);
  return out;
}
