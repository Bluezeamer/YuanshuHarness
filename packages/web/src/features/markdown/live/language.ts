// 渲染态与源码模式共用的 markdown 语言：commonmark + GFM，再加上与渲染端对齐的几处（中文强调、公式、frontmatter、wikilink）。
// 源码模式也用它，强调等范围才与渲染出来的一致；围栏代码块里的语言高亮按需加载（注册表见 language-data）。
import { commonmarkLanguage, markdown } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { GFM } from "@lezer/markdown";
import { cjkEmphasis } from "./cjkEmphasis";
import { frontmatterSyntax, mathSyntax, wikilinkSyntax } from "./syntax";

export interface LiveMarkdownOptions {
  /** `[[链接]]` 当作链接（只有笔记里才是，别处是普通文字） */
  wikilinks?: boolean;
}

export function liveMarkdown({ wikilinks = false }: LiveMarkdownOptions = {}) {
  return markdown({
    // markdownLanguage 自带的 Subscript / Superscript / Emoji 渲染端没有，所以从 commonmark 起步只加 GFM
    base: commonmarkLanguage,
    codeLanguages: languages,
    extensions: [
      frontmatterSyntax,
      GFM,
      cjkEmphasis,
      mathSyntax,
      ...(wikilinks ? [wikilinkSyntax] : []),
    ],
  });
}
