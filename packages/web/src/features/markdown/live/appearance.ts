// 渲染态的编辑器外观：阅读字体与行高来自根节点上的 `md-prose t-doc`（ui/type.css），所以这里只把 CodeMirror
// 自带的等宽字体、行高与行内边距让出来；没有行号与折叠栏。
import {
  defaultHighlightStyle,
  HighlightStyle,
  syntaxHighlighting,
} from "@codemirror/language";
import { EditorView } from "@codemirror/view";

// 渲染态只要代码的着色：标题、强调、链接、表头这些 markdown 结构的样子由装饰给，
// 默认高亮样式里它们的粗体、斜体、下划线、删除线要去掉（否则标题会带下划线）。
export const renderedHighlight = syntaxHighlighting(
  HighlightStyle.define(
    defaultHighlightStyle.specs.filter(
      (s) => !("fontWeight" in s || "fontStyle" in s || "textDecoration" in s),
    ),
  ),
);

/** 文件与笔记自带版心的内边距；卡片的内边距由卡片自己给（编辑态与展示态的文字才对得齐） */
export const proseTheme = (profile: "doc" | "card") =>
  EditorView.theme({
    "&": { height: "100%" },
    ".cm-scroller": {
      fontFamily: "inherit",
      lineHeight: "inherit",
      overflow: "auto",
    },
    ".cm-content": { padding: profile === "doc" ? "16px 16px 32px" : "0" },
    ".cm-line": { padding: "0" },
    ".cm-gutters": { display: "none" },
    "&.cm-focused": { outline: "none" },
  });

/** 根节点的类：排版（t-doc）、颜色（md-prose）与本编辑器自己的样式（cm-live） */
export const proseAttributes = EditorView.editorAttributes.of({
  class: "md-prose t-doc cm-live",
});
