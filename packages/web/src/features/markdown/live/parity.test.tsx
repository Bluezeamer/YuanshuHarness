import type { SyntaxNode } from "@lezer/common";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { expect, test } from "vitest";
import { texDelimiters } from "../math";
import { REMARK_PLUGINS } from "../remark";
import { liveMarkdown } from "./language";

// 编辑器的解析要与渲染端一致，否则渲染态里看到的与对话、卡片展示态里的不是一回事。
// 同一段文字分别交给 react-markdown（渲染端用的那一套插件）与编辑器的 lezer 语言，比较「哪些字被强调 / 加粗 / 删除 / 成公式」。
interface Features {
  em: string[];
  strong: string[];
  del: string[];
  math: string[];
  link: string[];
}

const fromRenderer = (text: string): Features => {
  const html = renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>
      {texDelimiters(text)}
    </ReactMarkdown>,
  );
  const root = new DOMParser().parseFromString(html, "text/html").body;
  const texts = (sel: string) =>
    [...root.querySelectorAll(sel)].map((e) => e.textContent ?? "");
  return {
    em: texts("em"),
    strong: texts("strong"),
    del: texts("del"),
    math: texts("code.language-math").map((s) => s.trim()),
    link: texts("a"),
  };
};

const language = liveMarkdown().language;

const fromEditor = (text: string): Features => {
  const out: Features = { em: [], strong: [], del: [], math: [], link: [] };
  const tree = language.parser.parse(text);
  // 节点里除去各层标记（`**`、`$`、`[`…）后的文字，对应渲染出来的 textContent
  const plain = (from: number, to: number) => {
    let s = "";
    let at = from;
    tree.iterate({
      from,
      to,
      enter(n) {
        if (/Mark$|^URL$/.test(n.name) && n.from >= from && n.to <= to) {
          s += text.slice(at, n.from);
          at = n.to;
        }
      },
    });
    return s + text.slice(at, to);
  };
  const inside = (
    n: { from: number; to: number; node: SyntaxNode },
    mark: string,
  ) => {
    const c = n.node.getChildren(mark);
    return [c[0]?.to ?? n.from, c.at(-1)?.from ?? n.to] as const;
  };
  tree.iterate({
    enter(n) {
      if (n.name === "Emphasis")
        out.em.push(plain(...inside(n, "EmphasisMark")));
      else if (n.name === "StrongEmphasis")
        out.strong.push(plain(...inside(n, "EmphasisMark")));
      else if (n.name === "Strikethrough")
        out.del.push(plain(...inside(n, "StrikethroughMark")));
      else if (n.name === "InlineMath" || n.name === "MathBlock")
        out.math.push(text.slice(...inside(n, "MathMark")).trim());
      else if (n.name === "Link" && n.node.getChild("URL"))
        // 只有带地址的才是链接（`[x]` 没有定义时渲染端是普通文字）
        out.link.push(plain(...inside(n, "LinkMark")));
    },
  });
  return out;
};

const same = (text: string) => {
  const a = fromRenderer(text);
  const b = fromEditor(text);
  expect(b, JSON.stringify(text)).toEqual(a);
  return a;
};

test("中文标点紧挨汉字的强调：与 remark-cjk-friendly 一致（这是 lezer 默认规则认不出的）", () => {
  expect(same("**注意：**正文").strong).toEqual(["注意："]);
  expect(same("**「你好」**世界").strong).toEqual(["「你好」"]);
  expect(same("他说**“好”**吧").strong).toEqual(["“好”"]);
  expect(same("*「强调」*字").em).toEqual(["「强调」"]);
  expect(same("（**强调**）").strong).toEqual(["强调"]);
  expect(same("**（注意）**文字").strong).toEqual(["（注意）"]);
  same("中文**加粗**中文");
  same("**日本語**は");
  same("你好**World**你好");
});

test("普通的强调规则不受影响：空格、词内的下划线、嵌套", () => {
  same("a **b** c");
  same("a*b*c");
  same("a_b_c");
  same("snake_case_name 与 _强调_");
  same("**bold with space **");
  same("** not **");
  same("**强**调和*斜*体");
  same("***both***");
  same("~~删除~~线");
  same("**~~删除~~粗**");
  same("[文字](http://a.b) 与 **[链接](http://c.d)**");
});

test("公式：行内的四种写法、整块、代码里的不算", () => {
  expect(same("$a^2$ 和 $$b$$").math).toEqual(["a^2", "b"]);
  expect(same("设 \\(x\\) 与 \\[y\\]").math).toEqual(["x", "y"]);
  expect(same("价格 $5 到 $6").math).toEqual(["5 到"]);
  expect(same("\\$5 \\$6").math).toEqual([]);
  expect(same("`$x$` 和 `\\(y\\)`").math).toEqual([]);
  expect(same("$$\n\\frac{a}{b}\n$$").math).toEqual(["\\frac{a}{b}"]);
  expect(same("\\[\nE=mc^2\n\\]").math).toEqual(["E=mc^2"]);
  // 整块里以列表、引用、标题开头的行不能被当成 markdown
  expect(same("$$\na\n+ b\n> c\n# d\n$$").math).toEqual(["a\n+ b\n> c\n# d"]);
  // 公式里的星号不是强调
  expect(same("$a*b*c$").em).toEqual([]);
  // 一串 `$` 开头与收尾长度对不上：不是公式，也不能从串里的第二个 `$` 重新开启
  expect(same("$$a$").math).toEqual([]);
});

test("没有地址的方括号不是链接；wikilink 默认关闭（只有笔记里才是链接）", () => {
  expect(same("见 [说明] 与 [[笔记]]").link).toEqual([]);
});

test("frontmatter：文档开头 --- 到 --- 是一块，里面不再按 markdown 解析；没有收尾或只是分隔线时不是", () => {
  const kinds = (text: string) => {
    const out: string[] = [];
    language.parser.parse(text).iterate({
      enter(n) {
        if (
          ["Frontmatter", "HorizontalRule", "SetextHeading2"].includes(n.name)
        )
          out.push(n.name);
      },
    });
    return out;
  };
  expect(kinds("---\nname: a\ndescription: b\n---\n# 标题\n")).toEqual([
    "Frontmatter",
  ]);
  expect(kinds("---\ntitle: x\n...\n正文")).toEqual(["Frontmatter"]);
  // 没有收尾：只是一条分隔线，后面的内容照常解析
  expect(kinds("---\ntitle: x\n\n# 标题\n")).toEqual(["HorizontalRule"]);
  // 分隔线加空行不是 frontmatter
  expect(kinds("---\n\n# 标题\n\n---\n")).toEqual([
    "HorizontalRule",
    "HorizontalRule",
  ]);
  // 不在文档开头的不算
  expect(kinds("前言\n\n---\na: b\n---\n")).not.toContain("Frontmatter");
});

test("wikilink：打开时 [[目标|别名]] 是一个节点，关闭时不是", () => {
  const names = (text: string, wikilinks: boolean) => {
    const out: string[] = [];
    liveMarkdown({ wikilinks })
      .language.parser.parse(text)
      .iterate({
        enter(n) {
          if (n.name === "WikiLink") out.push(text.slice(n.from, n.to));
        },
      });
    return out;
  };
  expect(names("见 [[设计原则]] 与 [[产品/研究#章节|研究]]。", true)).toEqual([
    "[[设计原则]]",
    "[[产品/研究#章节|研究]]",
  ]);
  expect(names("见 [[设计原则]]", false)).toEqual([]);
  expect(names("代码里 `[[x]]` 不算", true)).toEqual([]);
  expect(names("空的 [[ ]] 不算", true)).toEqual([]);
});
