// 渲染态的装饰：只改显示，不改文档（`state.doc` 永远是 md 原文）。
// 隐藏标记、行样式、列表符号与任务框；行内标记在选区碰到该节点时露出，块标记（`#`、`>`、列表符号）在光标所在行露出。
// 编辑器没有焦点时不露出任何标记，整篇是排好版的样子；点进去、光标落在哪儿，哪儿露出标记。
// 装饰由 StateField 提供：块级的替换（W3）只能这样给；整篇重建的成本对 LIVE_MAX 以内的文档可以忽略。
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import {
  type EditorState,
  type Extension,
  type Range,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  WidgetType,
} from "@codemirror/view";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import { cjkTrimEnd } from "../cjkLinks";
import type { ImageBase } from "../imageRef";
import { WIKILINK_SOURCE } from "../wikilink";
import {
  FrontmatterWidget,
  ImageWidget,
  MathWidget,
  MermaidWidget,
} from "./widgets";

export interface LiveOptions {
  /** `doc`：文件与笔记，有块级对象（属性块、图片、公式、mermaid）；`card`：画布卡片，展示态是轻量的，编辑态也不画这些 */
  profile: "doc" | "card";
  /** 相对图片地址相对于谁；不给就不画图片 */
  imageBase?: ImageBase;
}

// ---------- 装饰的缓存：同样的装饰用同一个对象，范围集合才便宜 ----------
const lines = new Map<string, Decoration>();
const lineDeco = (cls: string, style?: string): Decoration => {
  const key = `${cls}|${style ?? ""}`;
  let d = lines.get(key);
  if (!d) {
    d = Decoration.line({
      attributes: { class: cls, ...(style ? { style } : {}) },
    });
    lines.set(key, d);
  }
  return d;
};
const marks = new Map<string, Decoration>();
const markDeco = (cls: string, attrs?: Record<string, string>): Decoration => {
  const key = `${cls}|${JSON.stringify(attrs ?? {})}`;
  let d = marks.get(key);
  if (!d) {
    d = Decoration.mark({
      class: cls,
      ...(attrs ? { attributes: attrs } : {}),
    });
    marks.set(key, d);
  }
  return d;
};
const HIDE = Decoration.replace({});

// ---------- 小部件：列表圆点、任务框 ----------
class BulletWidget extends WidgetType {
  eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-bullet";
    el.textContent = "•";
    return el;
  }
}
const BULLET = Decoration.replace({ widget: new BulletWidget() });

class CheckWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    /** `[ ]` 或 `[x]` 的起点：点击时改写这三个字符 */
    readonly at: number,
  ) {
    super();
  }
  eq(o: CheckWidget): boolean {
    return o.checked === this.checked && o.at === this.at;
  }
  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-task";
    el.dataset.checked = String(this.checked);
    el.setAttribute("role", "checkbox");
    el.setAttribute("aria-checked", String(this.checked));
    el.addEventListener("mousedown", (e) => {
      // 不让编辑器因为这次点击移动光标
      e.preventDefault();
      view.dispatch({
        changes: {
          from: this.at + 1,
          to: this.at + 2,
          insert: this.checked ? " " : "x",
        },
        userEvent: "input",
      });
    });
    return el;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

// ---------- 构建 ----------
const HEADING = /^(?:ATX|Setext)Heading([1-6])$/;
const WIKI = new RegExp(WIKILINK_SOURCE, "d");

export function buildDecorations(
  state: EditorState,
  focused: boolean,
  opts: LiveOptions,
): DecorationSet {
  const doc = state.doc;
  const tree = ensureSyntaxTree(state, doc.length, 200) ?? syntaxTree(state);
  const out: Range<Decoration>[] = [];
  const sel = focused ? state.selection.ranges : [];
  const touches = (from: number, to: number) =>
    sel.some((r) => r.from <= to && r.to >= from);
  // 选区碰到 [from, to] 所在的各行
  const touchesLines = (from: number, to: number) =>
    touches(doc.lineAt(from).from, doc.lineAt(to).to);
  const text = (from: number, to: number) => doc.sliceString(from, to);
  const hide = (from: number, to: number) => {
    if (to > from) out.push(HIDE.range(from, to));
  };
  const mark = (
    cls: string,
    from: number,
    to: number,
    attrs?: Record<string, string>,
  ) => {
    if (to > from) out.push(markDeco(cls, attrs).range(from, to));
  };
  const eachLine = (
    from: number,
    to: number,
    f: (lineFrom: number) => void,
  ) => {
    for (let l = doc.lineAt(from); ; l = doc.line(l.number + 1)) {
      f(l.from);
      if (l.to >= to || l.number >= doc.lines) break;
    }
  };
  const lineClass = (from: number, to: number, cls: string, style?: string) =>
    eachLine(from, to, (at) => out.push(lineDeco(cls, style).range(at)));
  // 图片、frontmatter、mermaid 只在文档里出（卡片同屏几十张，太重）；公式两边都出
  const widgets = opts.profile === "doc";
  // 整块换成小部件（块的两端都在行边界上）：光标一进来整块就变回源码
  const replaceBlock = (from: number, to: number, widget: WidgetType) =>
    out.push(Decoration.replace({ widget, block: true }).range(from, to));
  // 图、公式、mermaid：小部件一直在源码上方，位置与内容不随光标变，CodeMirror 留着它的 DOM（不重新载入、不重新排版）；
  // 源码没被碰到时折叠成零高度，碰到时在小部件下面展开：新增的几行插在目标位置，下面的内容整体往下挪一截，小部件自己不动
  const widgetAbove = (from: number, to: number, widget: WidgetType) => {
    out.push(
      Decoration.widget({ widget, block: true, side: -1 }).range(
        doc.lineAt(from).from,
      ),
    );
    if (!touchesLines(from, to))
      out.push(Decoration.replace({ block: true }).range(from, to));
  };
  /** ```mermaid 围栏里的图表源码（只认顶层的围栏；里面是空的不算） */
  const diagramOf = (node: SyntaxNode): string | null => {
    if (node.parent?.name !== "Document") return null;
    const info = node.getChild("CodeInfo");
    if (!info || text(info.from, info.to).trim().toLowerCase() !== "mermaid")
      return null;
    const parts = node.getChildren("CodeText");
    const [a, b] = [parts[0], parts.at(-1)];
    const code = a && b ? text(a.from, b.to) : "";
    return code.trim() === "" ? null : code;
  };

  // 这几类里面的空行不是段落间隔（代码、公式、frontmatter 里的空行要保持整行高）
  const solid: Array<[number, number]> = [];
  // 列表：每一行只给一份（深层的覆盖浅层的），第一行带圆点要悬挂缩进
  const listLines = new Map<
    number,
    { depth: number; first: boolean; apart: boolean }
  >();

  tree.iterate({
    enter(n: SyntaxNodeRef) {
      const name = n.name;
      const heading = HEADING.exec(name);
      if (heading) {
        const setext = name.startsWith("Setext");
        const level = `cm-h${heading[1]}`;
        const underline = setext
          ? n.node.getChildren("HeaderMark").at(-1)
          : null;
        if (underline) {
          lineClass(n.from, underline.from - 1, level);
          lineClass(underline.from, underline.to, "cm-setext-line");
        } else {
          lineClass(n.from, n.to, level);
          if (!touchesLines(n.from, n.to))
            for (const m of n.node.getChildren("HeaderMark")) {
              // 连同 `#` 旁边的空格一起藏：隐藏的边界不落在光标上
              if (m.from === n.from)
                hide(m.from, m.to + (text(m.to, m.to + 1) === " " ? 1 : 0));
              else
                hide(m.from - (text(m.from - 1, m.from) === " " ? 1 : 0), m.to);
            }
        }
        return;
      }
      switch (name) {
        case "StrongEmphasis":
        case "Emphasis":
        case "Strikethrough": {
          const kind =
            name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark";
          const ms = n.node.getChildren(kind);
          const [a, b] = [ms[0], ms.at(-1)];
          if (!a || !b || a === b) return;
          const cls =
            name === "StrongEmphasis"
              ? "cm-strong"
              : name === "Emphasis"
                ? "cm-em"
                : "cm-del";
          mark(cls, a.to, b.from);
          if (!touches(n.from, n.to)) {
            hide(a.from, a.to);
            hide(b.from, b.to);
          }
          return;
        }
        case "InlineCode": {
          const ms = n.node.getChildren("CodeMark");
          const [a, b] = [ms[0], ms.at(-1)];
          if (!a || !b || a === b) return;
          mark("cm-code", a.to, b.from);
          if (!touches(n.from, n.to)) {
            hide(a.from, a.to);
            hide(b.from, b.to);
          }
          return;
        }
        case "Link": {
          const url = n.node.getChild("URL");
          const ms = n.node.getChildren("LinkMark");
          const [open, close] = [ms[0], ms[1]];
          // 引用式（`[x][ref]`）与没有地址的方括号不是链接
          if (!url || !open || !close) return;
          mark("cm-link", open.to, close.from, {
            "data-href": text(url.from, url.to),
          });
          if (!touches(n.from, n.to)) {
            hide(n.from, open.to);
            hide(close.from, n.to);
          }
          return;
        }
        case "Autolink": {
          const url = n.node.getChild("URL");
          const ms = n.node.getChildren("LinkMark");
          if (!url || ms.length < 2) return;
          mark("cm-link", url.from, url.to, {
            "data-href": text(url.from, url.to),
          });
          if (!touches(n.from, n.to)) {
            hide(n.from, url.from);
            hide(url.to, n.to);
          }
          return;
        }
        case "URL": {
          // 直接写在正文里的网址（Link / Image / Autolink 里的地址另有处理）
          const p = n.node.parent?.name;
          if (p === "Link" || p === "Image" || p === "Autolink") return;
          const end = n.from + cjkTrimEnd(text(n.from, n.to));
          mark("cm-link", n.from, end, { "data-href": text(n.from, end) });
          return;
        }
        case "WikiLink": {
          const m = WIKI.exec(text(n.from, n.to));
          const label = m?.indices?.[2] ?? m?.indices?.[1];
          if (!m || !label) return;
          mark("cm-wikilink", n.from + label[0], n.from + label[1], {
            "data-wiki": m[1] ?? "",
          });
          if (!touches(n.from, n.to)) {
            hide(n.from, n.from + label[0]);
            hide(n.from + label[1], n.to);
          }
          return;
        }
        case "InlineMath": {
          const ms = n.node.getChildren("MathMark");
          const [a, b] = [ms[0], ms.at(-1)];
          const tex = a && b && a !== b ? text(a.to, b.from).trim() : "";
          if (tex && !touches(n.from, n.to)) {
            out.push(
              Decoration.replace({ widget: new MathWidget(tex, false) }).range(
                n.from,
                n.to,
              ),
            );
            return false;
          }
          mark("cm-math", n.from, n.to);
          return;
        }
        case "Escape":
          if (!touches(n.from, n.to)) hide(n.from, n.from + 1);
          return;
        case "Image": {
          const url = n.node.getChild("URL");
          const [open, close] = n.node.getChildren("LinkMark");
          const src = url ? text(url.from, url.to).replace(/^<|>$/g, "") : "";
          // 外链不自动加载（会向第三方发请求）；没有位置（卡片）、没有地址的也不画
          if (
            !widgets ||
            !opts.imageBase ||
            !open ||
            !close ||
            src === "" ||
            /^https?:\/\//i.test(src)
          ) {
            mark("cm-image-src", n.from, n.to);
            return;
          }
          // 图一直在源码前面（行内小部件，位置与内容不随光标变，CodeMirror 留着它的 DOM）：源码没被碰到时隐藏，
          // 碰到时紧接在图后面露出，哪种位置（独占一行、列表、引用、夹在文字中间）都一样，图不动、不重新载入
          out.push(
            Decoration.widget({
              widget: new ImageWidget(
                src,
                text(open.to, close.from),
                opts.imageBase,
              ),
              side: -1,
            }).range(n.from),
          );
          if (touches(n.from, n.to)) mark("cm-image-src", n.from, n.to);
          else hide(n.from, n.to);
          return false;
        }
        case "QuoteMark": {
          lineClass(n.from, n.to, "cm-quote");
          if (!touchesLines(n.from, n.to))
            hide(n.from, n.to + (text(n.to, n.to + 1) === " " ? 1 : 0));
          return;
        }
        case "HorizontalRule":
          lineClass(n.from, n.to, "cm-hr");
          if (!touchesLines(n.from, n.to)) hide(n.from, n.to);
          return;
        case "ListItem": {
          let depth = 0;
          for (let p = n.node.parent; p; p = p.parent)
            if (p.name === "ListItem") depth++;
          const first = doc.lineAt(n.from).from;
          // 渲染端项与项之间、嵌套列表与上一项之间隔 0.25em；顶层列表的第一项没有（前面是段间距）
          const apart = depth > 0 || n.node.prevSibling !== null;
          eachLine(n.from, n.to, (at) =>
            listLines.set(at, { depth, first: at === first, apart }),
          );
          return;
        }
        case "ListMark": {
          const item = n.node.parent;
          if (item?.name !== "ListItem") return;
          const lineFrom = doc.lineAt(n.from).from;
          if (touchesLines(n.from, n.to)) return;
          const bullet = text(n.from, n.to).length === 1;
          const task = item.getChild("Task")?.getChild("TaskMarker");
          // 行首的缩进空白不显示，层级靠悬挂缩进（引用里的列表行首是 `>`，不是空白，不动）
          if (/^\s*$/.test(text(lineFrom, n.from))) hide(lineFrom, n.from);
          if (bullet && task) {
            const checked = /\[[xX]\]/.test(text(task.from, task.to));
            out.push(
              Decoration.replace({
                widget: new CheckWidget(checked, task.from),
              }).range(
                n.from,
                task.to + (text(task.to, task.to + 1) === " " ? 1 : 0),
              ),
            );
          } else if (bullet) out.push(BULLET.range(n.from, n.to + 1));
          else
            mark(
              "cm-li-num",
              n.from,
              n.to + (text(n.to, n.to + 1) === " " ? 1 : 0),
            );
          return;
        }
        case "FencedCode":
        case "CodeBlock": {
          solid.push([n.from, n.to]);
          const diagram =
            widgets && name === "FencedCode" ? diagramOf(n.node) : null;
          if (diagram !== null) {
            widgetAbove(n.from, n.to, new MermaidWidget(diagram));
            if (!touchesLines(n.from, n.to)) return false;
          }
          const first = doc.lineAt(n.from);
          const last = doc.lineAt(n.to);
          // 围栏有收尾才有「最后一行是围栏」
          const closed = n.node.getChildren("CodeMark").length >= 2;
          eachLine(n.from, n.to, (at) => {
            const cls = [
              "cm-code-block",
              at === first.from ? "cm-code-first" : "",
              at === last.from ? "cm-code-last" : "",
              name === "FencedCode" &&
              (at === first.from || (closed && at === last.from))
                ? "cm-fence-line"
                : "",
            ];
            out.push(lineDeco(cls.filter(Boolean).join(" ")).range(at));
          });
          return;
        }
        case "Frontmatter":
          solid.push([n.from, n.to]);
          if (widgets && !touchesLines(n.from, n.to)) {
            replaceBlock(
              n.from,
              n.to,
              new FrontmatterWidget(text(n.from, n.to)),
            );
            return false;
          }
          lineClass(n.from, n.to, "cm-fm");
          return;
        case "MathBlock": {
          solid.push([n.from, n.to]);
          const ms = n.node.getChildren("MathMark");
          const [a, b] = [ms[0], ms.at(-1)];
          // 没有收尾的整块只有开头一个标记：不排版，照源码显示
          const tex = a && b && a !== b ? text(a.to, b.from).trim() : "";
          if (tex) {
            widgetAbove(n.from, n.to, new MathWidget(tex, true));
            if (!touchesLines(n.from, n.to)) return false;
          }
          lineClass(n.from, n.to, "cm-mathblock");
          return;
        }
        case "Table": {
          solid.push([n.from, n.to]);
          const last = doc.lineAt(n.to).from;
          eachLine(n.from, n.to, (at) => {
            const head = at === doc.lineAt(n.from).from;
            out.push(
              lineDeco(
                `cm-tbl${head ? " cm-tbl-head" : ""}${at === last ? " cm-tbl-last" : ""}`,
              ).range(at),
            );
          });
          return;
        }
        case "TableDelimiter":
          mark("cm-tbl-pipe", n.from, n.to);
          return;
      }
    },
  });

  for (const [at, { depth, first, apart }] of listLines)
    out.push(
      lineDeco(
        !first ? "cm-li-cont" : apart ? "cm-li cm-li-apart" : "cm-li",
        `--d:${depth}`,
      ).range(at),
    );

  // 段落之间的空行：整行高太松，缩成渲染端的段间距
  const isSolid = (pos: number) => solid.some(([a, b]) => pos >= a && pos <= b);
  for (let i = 1; i <= doc.lines; i++) {
    const l = doc.line(i);
    if (l.length === 0 && !isSolid(l.from) && !listLines.has(l.from))
      out.push(lineDeco("cm-gap").range(l.from));
  }

  return Decoration.set(out, true);
}

// ---------- 状态：焦点、冻结（输入法组词与鼠标按下期间不重建） ----------
export const setFocused = StateEffect.define<boolean>();
/** 输入法组词、鼠标按下期间冻结装饰重建：只把已有的按改动映射，结束后重建一次 */
export const setFrozen = StateEffect.define<{
  composing?: boolean;
  pointer?: boolean;
}>();

interface FieldValue {
  deco: DecorationSet;
  focused: boolean;
  composing: boolean;
  pointer: boolean;
  /** 冻结期间攒下了要重建的改动 */
  stale: boolean;
}

export function liveDecorations(opts: LiveOptions): Extension {
  const field = StateField.define<FieldValue>({
    create: (state) => ({
      deco: buildDecorations(state, false, opts),
      focused: false,
      composing: false,
      pointer: false,
      stale: false,
    }),
    update(v, tr) {
      let { focused, composing, pointer } = v;
      for (const e of tr.effects) {
        if (e.is(setFocused)) focused = e.value;
        if (e.is(setFrozen)) {
          composing = e.value.composing ?? composing;
          pointer = e.value.pointer ?? pointer;
        }
      }
      const changed =
        tr.docChanged ||
        tr.selection !== undefined ||
        focused !== v.focused ||
        syntaxTree(tr.state) !== syntaxTree(tr.startState);
      if (composing || pointer)
        return {
          deco: tr.docChanged ? v.deco.map(tr.changes) : v.deco,
          focused,
          composing,
          pointer,
          stale: v.stale || changed,
        };
      if (!changed && !v.stale && !v.composing && !v.pointer)
        return { ...v, focused, composing, pointer };
      return {
        deco: buildDecorations(tr.state, focused, opts),
        focused,
        composing,
        pointer,
        stale: false,
      };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });
  return [
    field,
    EditorView.focusChangeEffect.of((_state, focusing) =>
      setFocused.of(focusing),
    ),
  ];
}
