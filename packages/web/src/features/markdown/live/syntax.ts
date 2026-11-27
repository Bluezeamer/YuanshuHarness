// 编辑器里补的几种 markdown 语法，与渲染端（markdown/remark.ts、math.ts、wikilinks.ts）保持一致：
// 公式（`$..$`、`\(..\)`、`\[..\]` 行内，`$$` / `\[` 独占一行的整块）、`[[wikilink]]`、文档开头的 frontmatter。
// lezer 默认只带 CommonMark 与 GFM，这些在渲染端有、编辑器里没有，渲染态里就会对不上。
import type { MarkdownConfig } from "@lezer/markdown";
import { FRONTMATTER, FRONTMATTER_SCAN } from "../frontmatter";
import { WIKILINK_SOURCE } from "../wikilink";

const DOLLAR = 36;
const BACKSLASH = 92;
const OPEN_PAREN = 40;
const CLOSE_PAREN = 41;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;

/**
 * 公式。行内：`$..$`（开头一串 `$`，收尾是同样长度的一串；只有一串 `$` 的开头能开启，与 remark-math 一致）、
 * `\(..\)`、`\[..\]`（与 math.ts 的 texDelimiters 同一规则：开头的反斜杠前面不能再有反斜杠，内容不能为空）。
 * 整块：独占一行的 `$$`（后面可跟不含 `$` 的说明）到同样长度以上的 `$$` 行，或独占一行的 `\[` 到 `\]`；
 * 整块里的内容不再当 markdown 解析（里面以 `+`、`-`、`>` 开头的行才不会被当成列表和引用）。
 * 只认顶层的整块：放在列表、引用里的 `$$` 退回成跨行的行内公式。
 */
export const mathSyntax: MarkdownConfig = {
  defineNodes: ["InlineMath", { name: "MathBlock", block: true }, "MathMark"],
  parseInline: [
    {
      name: "InlineMath",
      parse(cx, next, pos) {
        if (next !== DOLLAR) return -1;
        // 前面紧挨着没被转义的 `$`：这是上一串里的一个，不能再开启
        if (cx.char(pos - 1) === DOLLAR && cx.char(pos - 2) !== BACKSLASH)
          return -1;
        let open = pos + 1;
        while (cx.char(open) === DOLLAR) open++;
        const size = open - pos;
        for (let i = open; i < cx.end; ) {
          if (cx.char(i) !== DOLLAR) {
            i++;
            continue;
          }
          let j = i + 1;
          while (cx.char(j) === DOLLAR) j++;
          if (j - i === size && i > open)
            return cx.addElement(
              cx.elt("InlineMath", pos, j, [
                cx.elt("MathMark", pos, open),
                cx.elt("MathMark", i, j),
              ]),
            );
          i = j;
        }
        return -1;
      },
    },
    {
      name: "InlineMathBackslash",
      // 反斜杠加标点默认是转义，要抢在它前面
      before: "Escape",
      parse(cx, next, pos) {
        if (next !== BACKSLASH || cx.char(pos - 1) === BACKSLASH) return -1;
        const open = cx.char(pos + 1);
        if (open !== OPEN_PAREN && open !== OPEN_BRACKET) return -1;
        const close = open === OPEN_PAREN ? CLOSE_PAREN : CLOSE_BRACKET;
        for (let i = pos + 3; i < cx.end; i++) {
          if (
            cx.char(i) === BACKSLASH &&
            cx.char(i + 1) === close &&
            cx.char(i - 1) !== BACKSLASH
          )
            return cx.addElement(
              cx.elt("InlineMath", pos, i + 2, [
                cx.elt("MathMark", pos, pos + 2),
                cx.elt("MathMark", i, i + 2),
              ]),
            );
        }
        return -1;
      },
    },
  ],
  parseBlock: [
    {
      name: "MathBlock",
      before: "LinkReference",
      parse(cx, line) {
        if (cx.depth > 1 || line.indent - line.baseIndent >= 4) return false;
        const rest = line.text.slice(line.pos);
        const dollars = /^(\${2,})[^$]*$/.exec(rest)?.[1];
        const bracket = dollars === undefined && rest.trimEnd() === "\\[";
        if (dollars === undefined && !bracket) return false;
        const from = cx.lineStart + line.pos;
        const marks = [cx.elt("MathMark", from, from + (dollars?.length ?? 2))];
        const closes = (text: string): number => {
          const t = text.trimEnd();
          if (dollars !== undefined)
            return /^\$+$/.test(t) && t.length >= dollars.length ? t.length : 0;
          return t === "\\]" ? 2 : 0;
        };
        while (cx.nextLine()) {
          const len = closes(line.text.slice(line.pos));
          if (len > 0 && line.indent - line.baseIndent < 4) {
            const at = cx.lineStart + line.pos;
            marks.push(cx.elt("MathMark", at, at + len));
            cx.nextLine();
            cx.addElement(cx.elt("MathBlock", from, at + len, marks));
            return true;
          }
        }
        // 没有收尾：和围栏代码块一样，到文档（容器）末尾为止
        cx.addElement(cx.elt("MathBlock", from, cx.prevLineEnd(), marks));
        return true;
      },
    },
  ],
};

/** `[[目标]]` 与 `[[目标|别名]]`：只在笔记（`.canvas/` 里的 md）里是链接，别处是普通文字，所以按需加入 */
export const wikilinkSyntax: MarkdownConfig = {
  defineNodes: ["WikiLink", "WikiLinkMark"],
  parseInline: [
    {
      name: "WikiLink",
      before: "Link",
      parse(cx, next, pos) {
        if (next !== OPEN_BRACKET || cx.char(pos + 1) !== OPEN_BRACKET)
          return -1;
        const m = new RegExp(WIKILINK_SOURCE, "y").exec(
          cx.slice(pos, Math.min(cx.end, pos + 400)),
        );
        if (!m || (m[1] ?? "").trim() === "") return -1;
        const end = pos + m[0].length;
        return cx.addElement(
          cx.elt("WikiLink", pos, end, [
            cx.elt("WikiLinkMark", pos, pos + 2),
            cx.elt("WikiLinkMark", end - 2, end),
          ]),
        );
      },
    },
  ],
};

// 文档开头的 `---` … `---`（或 `...`）。收尾行要先看全文才知道有没有（没有收尾的 `---` 只是分隔线，
// 不能一路吞到文档末尾），所以在包装层里先扫一遍开头，把结果按这次解析的输入记下来，块解析器再取。
// 键用输入（包装层与 BlockContext 拿到的是同一个）而不是 inner：别的带 wrap 的扩展（围栏代码的混合解析）会包在外面。
const frontmatterEnd = new WeakMap<object, number>();
/** BlockContext 持有的输入（类型里是私有的，运行时在 `input` 上；测试守着它） */
const inputOf = (cx: object): object => (cx as { input: object }).input;

/** 文档开头的 frontmatter（认法见 ../frontmatter.ts） */
export const frontmatterSyntax: MarkdownConfig = {
  defineNodes: [{ name: "Frontmatter", block: true }, "FrontmatterMark"],
  wrap(inner, input) {
    const m = FRONTMATTER.exec(
      input.read(0, Math.min(input.length, FRONTMATTER_SCAN)),
    );
    if (m) frontmatterEnd.set(input, m[0].trimEnd().length);
    return inner;
  },
  parseBlock: [
    {
      name: "Frontmatter",
      before: "HorizontalRule",
      parse(cx, line) {
        const end = frontmatterEnd.get(inputOf(cx));
        if (end === undefined || cx.lineStart !== 0 || line.pos !== 0)
          return false;
        const closeFrom = end - 3;
        let more = cx.nextLine();
        while (more && cx.lineStart < closeFrom) more = cx.nextLine();
        const marks = [
          cx.elt("FrontmatterMark", 0, 3),
          cx.elt("FrontmatterMark", closeFrom, end),
        ];
        cx.nextLine();
        cx.addElement(cx.elt("Frontmatter", 0, end, marks));
        return true;
      },
    },
  ],
};
