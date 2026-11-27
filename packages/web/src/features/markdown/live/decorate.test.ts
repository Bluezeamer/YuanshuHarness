import { EditorState } from "@codemirror/state";
import { expect, test } from "vitest";
import { buildDecorations } from "./decorate";
import { wrapTransaction } from "./format";
import { liveMarkdown } from "./language";

// 给定文字与选区，看哪些范围被隐藏、哪些行带什么样式（装饰是纯函数，不需要真的挂编辑器）
const decos = (
  doc: string,
  at: number | null,
  wikilinks = false,
  images = false,
) => {
  const state = EditorState.create({
    doc,
    selection: { anchor: at ?? 0 },
    extensions: [liveMarkdown({ wikilinks })],
  });
  const set = buildDecorations(state, at !== null, {
    profile: "doc",
    ...(images ? { imageBase: { kind: "file", env: "local", dir: "/w" } } : {}),
  });
  const hidden: string[] = [];
  const lines: Record<string, string> = {};
  const marks: string[] = [];
  set.between(0, doc.length, (from, to, d) => {
    const spec = d.spec as { class?: string; attributes?: { class?: string } };
    if (to > from && !spec.class && !spec.attributes && !("widget" in d.spec))
      hidden.push(doc.slice(from, to));
    else if (spec.attributes?.class)
      lines[String(from)] = spec.attributes.class;
    else if (spec.class) marks.push(`${spec.class}:${doc.slice(from, to)}`);
    else if (to > from) hidden.push(`widget:${doc.slice(from, to)}`);
  });
  return { hidden, lines, marks };
};

test("没有焦点：行内与块标记都藏起来，整篇是排好版的样子", () => {
  const r = decos("# 标题\n\n**粗**与*斜*与`码`", null);
  expect(r.hidden).toEqual(["# ", "**", "**", "*", "*", "`", "`"]);
  expect(r.lines["0"]).toContain("cm-h1");
  expect(r.marks).toEqual(["cm-strong:粗", "cm-em:斜", "cm-code:码"]);
});

test("光标在行内某一节点里（含两端）：只有这一节点的标记露出，别的照藏", () => {
  const doc = "**粗**与*斜*";
  expect(decos(doc, 3).hidden).toEqual(["*", "*"]); // 在「粗」里：斜的标记仍藏
  expect(decos(doc, 5).hidden).toEqual(["*", "*"]); // 紧挨着粗的末尾：算碰到
  expect(decos(doc, 0).hidden).toEqual(["*", "*"]); // 行首
  expect(decos(doc, doc.length).hidden).toEqual(["**", "**"]); // 斜的末尾
});

test("块标记（标题 #、引用 >）按行露出：光标在这一行才露出", () => {
  const doc = "# 一\n\n> 引\n\n## 二";
  expect(decos(doc, 1).hidden).toEqual(["> ", "## "]);
  expect(decos(doc, 8).hidden).toEqual(["# ", "## "]);
});

test("链接只留文字，地址与括号在光标进来时露出；Ctrl+点击要用的地址挂在文字上", () => {
  const doc = "见[说明](https://a.b/c)。";
  const out = decos(doc, null);
  expect(out.hidden).toEqual(["[", "](https://a.b/c)"]);
  expect(out.marks).toEqual(["cm-link:说明"]);
  expect(decos(doc, 3).hidden).toEqual([]);
});

test("没有地址的方括号、引用式链接不当链接", () => {
  expect(decos("见 [说明] 与 [甲][乙]", null).hidden).toEqual([]);
});

test("网址在中文标点处收尾", () => {
  expect(decos("见 https://a.com，然后", null).marks).toEqual([
    "cm-link:https://a.com",
  ]);
});

test("wikilink 只留别名（没有别名留目标），打开 wikilinks 才算", () => {
  expect(decos("见 [[产品/研究|研究]]", null, true).hidden).toEqual([
    "[[产品/研究|",
    "]]",
  ]);
  expect(decos("见 [[设计]]", null, true).hidden).toEqual(["[[", "]]"]);
  expect(decos("见 [[设计]]", null, false).hidden).toEqual([]);
});

test("列表：缩进与符号换成圆点、嵌套靠悬挂缩进的层数；任务框换成复选框", () => {
  const doc = "- 一\n  - 二\n- [x] 三\n1. 四";
  const r = decos(doc, null);
  // 嵌套的那一行先藏行首缩进，再把符号换成圆点
  expect(r.hidden).toEqual(["widget:- ", "  ", "widget:- ", "widget:- [x] "]);
  expect(
    Object.values(r.lines).filter((c) => c.includes("cm-li")),
  ).toHaveLength(4);
  expect(r.marks).toContain("cm-li-num:1. ");
});

test("列表项之间留渲染端的项间距：每个列表的第一项不加，其余项与嵌套的第一项加", () => {
  const doc = "- 一\n  - 二\n- 三\n\n1. 四";
  const r = decos(doc, null);
  const apart = (line: string) =>
    r.lines[String(doc.indexOf(line))]?.includes("cm-li-apart") === true;
  expect([
    apart("- 一"),
    apart("  - 二"),
    apart("- 三"),
    apart("1. 四"),
  ]).toEqual([false, true, true, false]);
});

test("围栏代码块里的空行保持整行高，段落之间的空行才缩成间隔", () => {
  const r = decos("段一\n\n```\n甲\n\n乙\n```\n\n段二", null);
  const gaps = Object.entries(r.lines)
    .filter(([, c]) => c.includes("cm-gap"))
    .map(([at]) => Number(at));
  // 位置 3（段一后）与第二个围栏后的空行；围栏里的空行（甲后）不算
  expect(gaps).toHaveLength(2);
  expect(gaps).not.toContain(10);
});

test("格式快捷键：包起来、去掉、强调与加粗互不吞", () => {
  const run = (doc: string, from: number, to: number, mark: string) => {
    const state = EditorState.create({
      doc,
      selection: { anchor: from, head: to },
    });
    const next = wrapTransaction(state, mark).state;
    return { text: next.doc.toString(), sel: next.selection.main };
  };
  expect(run("a x b", 2, 3, "**")).toMatchObject({ text: "a **x** b" });
  expect(run("a **x** b", 4, 5, "**")).toMatchObject({ text: "a x b" });
  expect(run("a *x* b", 3, 4, "*")).toMatchObject({ text: "a x b" });
  // 加粗里再加强调：三个星号；去掉强调：回到加粗
  expect(run("**x**", 2, 3, "*").text).toBe("***x***");
  expect(run("***x***", 3, 4, "*").text).toBe("**x**");
  // 选中的文字自己带着标记
  expect(run("**x**", 0, 5, "**").text).toBe("x");
  // 没选中：落在两个标记中间
  const empty = run("ab", 1, 1, "**");
  expect(empty.text).toBe("a****b");
  expect(empty.sel.head).toBe(3);
});

// 块级与行内的小部件：哪些范围被换成了哪种小部件（`[block]` 是块；from 与 to 相同的是留在源码上方的块，行内的是替换源码）
const widgetsOf = (
  doc: string,
  at: number | null,
  opts: { profile?: "doc" | "card"; imageBase?: boolean } = {},
) => {
  const state = EditorState.create({
    doc,
    selection: { anchor: at ?? 0 },
    extensions: [liveMarkdown({ wikilinks: false })],
  });
  const set = buildDecorations(state, at !== null, {
    profile: opts.profile ?? "doc",
    ...(opts.imageBase === false
      ? {}
      : { imageBase: { kind: "file", env: "local", dir: "/w" } }),
  });
  const out: string[] = [];
  set.between(0, doc.length, (from, to, d) => {
    const w = (d.spec as { widget?: object }).widget;
    const name = w?.constructor.name ?? "";
    if (/^(Frontmatter|Image|Math|Mermaid)Widget$/.test(name))
      out.push(
        `${name}${(d.spec as { block?: boolean }).block ? "[block]" : ""}@${from}-${to}`,
      );
  });
  return out;
};

test("frontmatter：没有光标折叠成属性块，光标进来露出源码", () => {
  const doc = "---\nname: x\n---\n\n正文";
  const end = doc.indexOf("\n\n");
  expect(widgetsOf(doc, null)).toEqual([`FrontmatterWidget[block]@0-${end}`]);
  expect(widgetsOf(doc, 6)).toEqual([]);
  expect(decos(doc, 6).lines["0"]).toContain("cm-fm");
  // 光标在正文里：属性块照旧
  expect(widgetsOf(doc, doc.length)).toEqual([
    `FrontmatterWidget[block]@0-${end}`,
  ]);
});

test("mermaid 围栏：图一直在源码上方、位置与内容不随光标变（DOM 才不会重建）；源码没碰到时折叠，光标在里面时展开", () => {
  const doc = "前\n\n```mermaid\ngraph TD\n  A-->B\n```\n\n后";
  const from = doc.indexOf("```");
  const to = doc.indexOf("\n\n后");
  const shown = [`MermaidWidget[block]@${from}-${from}`];
  expect(widgetsOf(doc, null)).toEqual(shown);
  expect(widgetsOf(doc, from + 12)).toEqual(shown);
  expect(decos(doc, null).hidden).toEqual([doc.slice(from, to)]);
  expect(decos(doc, from + 12).hidden).toEqual([]);
  expect(decos(doc, from + 12).lines[String(from)]).toContain("cm-code-block");
});

test("围栏换成图的条件：顶层、语言是 mermaid、里面有内容", () => {
  expect(widgetsOf("```ts\nlet a\n```", null)).toEqual([]);
  expect(widgetsOf("```mermaid\n```", null)).toEqual([]);
  expect(widgetsOf("- 项\n\n  ```mermaid\n  graph TD\n  ```", null)).toEqual(
    [],
  );
});

test("整块公式与行内公式：整块的排版一直在源码上方（同 mermaid），行内的没有光标排版、光标进来露出源码", () => {
  const block = "$$\nx^2\n$$";
  expect(widgetsOf(block, null)).toEqual(["MathWidget[block]@0-0"]);
  expect(widgetsOf(block, 3)).toEqual(["MathWidget[block]@0-0"]);
  expect(decos(block, null).hidden).toEqual([block]);
  expect(decos(block, 3).hidden).toEqual([]);
  // 没有收尾的整块不排版
  expect(widgetsOf("$$\nx^2", null)).toEqual([]);
  const inline = "有 $a^2$ 在";
  expect(widgetsOf(inline, null)).toEqual(["MathWidget@2-7"]);
  expect(widgetsOf(inline, 4)).toEqual([]);
  expect(decos(inline, 4).marks).toEqual(["cm-math:$a^2$"]);
});

test("图：小部件一直在源码前面、不随光标变；源码没碰到时隐藏，碰到时露出（独占一行、列表、引用、夹在文字中间都一样）", () => {
  for (const doc of [
    "前\n\n![图](a.png)\n\n后",
    "- ![图](a.png)",
    "> ![图](a.png)",
    "看 ![图](a.png) 吧",
    "![图](a.png) 后面还有",
  ]) {
    const at = doc.indexOf("![");
    const src = "![图](a.png)";
    const shown = [`ImageWidget@${at}-${at}`];
    expect(widgetsOf(doc, null)).toEqual(shown);
    expect(widgetsOf(doc, at + 3)).toEqual(shown);
    expect(decos(doc, null, false, true).hidden).toContain(src);
    expect(decos(doc, at + 3, false, true).hidden).not.toContain(src);
    expect(decos(doc, at + 3, false, true).marks).toContain(
      `cm-image-src:${src}`,
    );
  }
  // 外链、没有位置的不画
  expect(widgetsOf("![图](https://a.b/c.png)", null)).toEqual([]);
  expect(widgetsOf("![图](a.png)", null, { imageBase: false })).toEqual([]);
});

test("卡片（profile 为 card）：只有公式出小部件（行内与整块），图片、frontmatter、mermaid 不出", () => {
  const doc =
    "---\nname: x\n---\n\n$$\nx\n$$\n\n```mermaid\ngraph TD\n```\n\n![图](a.png) $y$";
  const math = doc.indexOf("$$");
  const inline = doc.lastIndexOf("$y$");
  expect(widgetsOf(doc, null, { profile: "card" })).toEqual([
    `MathWidget[block]@${math}-${math}`,
    `MathWidget@${inline}-${inline + 3}`,
  ]);
  expect(widgetsOf(doc, null)).toHaveLength(5);
});
