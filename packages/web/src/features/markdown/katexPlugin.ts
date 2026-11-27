// KaTeX 的渲染插件与样式：整块按需加载（useMath.ts 动态 import），不进入口包。
// 出错的公式（语法不对、命令不认识）不抛，原文照显示，颜色走令牌；中文等非 LaTeX 字符不告警。
import "katex/dist/katex.min.css";
import rehypeKatex from "rehype-katex";
import type { MathRehype } from "./useMath";

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

// 独占一块的公式（`pre > code.math-display`）：rehype-katex 会把整个 pre 换掉，pre 上的原文偏移标注
// （见 copySource.ts）跟着丢了，复制成 Markdown 就整段失效。先把 pre 改成 div（标注留在它身上），
// 它就只换里面的 code。
function rehypeMathBlock() {
  const walk = (node: HastNode) => {
    const only = node.children?.length === 1 ? node.children[0] : undefined;
    const classes = only?.properties?.className;
    if (
      node.tagName === "pre" &&
      only?.tagName === "code" &&
      Array.isArray(classes) &&
      classes.includes("math-display")
    )
      node.tagName = "div";
    for (const c of node.children ?? []) walk(c);
  };
  return walk;
}

export const MATH_REHYPE: MathRehype = [
  rehypeMathBlock,
  [rehypeKatex, { errorColor: "var(--danger)", strict: "ignore" }],
];
