// 单个公式的排版（渲染态里的公式小部件用）：整块按需加载（动态 import），连同 KaTeX 的样式与字体，
// 与 katexPlugin 同一个规矩，不进入口包。出错的公式（语法不对、命令不认识）不抛，原文照显示，颜色走令牌。
import "katex/dist/katex.min.css";
import katex from "katex";

export const texToHtml = (tex: string, display: boolean): string =>
  katex.renderToString(tex, {
    displayMode: display,
    throwOnError: false,
    errorColor: "var(--danger)",
    strict: "ignore",
  });
