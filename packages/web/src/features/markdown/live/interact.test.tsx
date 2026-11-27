import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, test, vi } from "vitest";
import { liveDecorations, setFocused } from "./decorate";
import { enterSkippedBlock, liveInteractions } from "./interact";
import { liveMarkdown } from "./language";

const views: EditorView[] = [];
const mount = (doc: string, onOpenWikilink = vi.fn()) => {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        liveMarkdown({ wikilinks: true }),
        liveDecorations({ profile: "doc" }),
        liveInteractions({ onOpenWikilink }),
      ],
    }),
  });
  views.push(view);
  return view;
};
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  vi.restoreAllMocks();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
// 光标在「粗」里时 `**` 露出，在文档末尾时藏起来
const shown = (v: EditorView) => v.contentDOM.textContent?.includes("**");
const focused = (doc: string) => {
  const view = mount(doc);
  view.dispatch({
    effects: setFocused.of(true),
    selection: { anchor: doc.length },
  });
  return view;
};

test("输入法组词期间不重建装饰（标记不在组词中途冒出来），组词结束后重建", async () => {
  const view = focused("**粗**与斜");
  expect(shown(view)).toBe(false);
  view.contentDOM.dispatchEvent(
    new Event("compositionstart", { bubbles: true }),
  );
  view.dispatch({ selection: { anchor: 3 } });
  expect(shown(view)).toBe(false);
  view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
  await wait(20);
  expect(shown(view)).toBe(true);
});

test("鼠标按下期间不重建装饰（点标题时 # 不抢先冒出来、文字不在鼠标下移位），抬起约 100ms 后重建", async () => {
  const view = focused("**粗**与斜");
  view.contentDOM.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  view.dispatch({ selection: { anchor: 3 } });
  expect(shown(view)).toBe(false);
  window.dispatchEvent(new Event("pointerup"));
  await wait(40);
  expect(shown(view)).toBe(false);
  await wait(120);
  expect(shown(view)).toBe(true);
});

test("点块级小部件（mermaid、整块公式、属性块）：光标放到它的源码开头，源码随之露出", async () => {
  const doc = "---\na: 1\n---\n\n$$\nx\n$$\n\n```mermaid\ngraph TD\n```\n\n尾";
  const view = mount(doc);
  const press = (sel: string) =>
    view.dom
      .querySelector(sel)
      ?.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
  for (const [sel, source] of [
    [".cm-mermaid", "```mermaid"],
    [".cm-math-block", "$$"],
    [".cm-props", "---"],
  ] as const) {
    view.dispatch({ selection: { anchor: doc.length } });
    press(sel);
    expect(view.state.selection.main.head).toBe(doc.indexOf(source));
  }
});

test("方向键走进被折叠的块：原生移动跳过了它就落在它靠近自己的一端，露出源码；没跳过、选区不是光标时不接管", () => {
  const doc = "上\n\n$$\nx\n$$\n\n```mermaid\ngraph TD\n```\n\n下";
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        liveMarkdown({ wikilinks: false }),
        liveDecorations({
          profile: "doc",
          imageBase: { kind: "file", env: "local", dir: "/w" },
        }),
      ],
    }),
  });
  views.push(view);
  const img = doc.indexOf("$$");
  const imgEnd = img + "$$\nx\n$$".length;
  const fenceEnd = doc.indexOf("\n\n下");
  const at = (pos: number) => view.dispatch({ selection: { anchor: pos } });
  // 没有布局时算不出视觉位置：原生向上 / 向下的落点由用例指定（真实的移动由 verify-wysiwyg 在浏览器里验）
  const nativeTo = (pos: number) =>
    vi
      .spyOn(view, "moveVertically")
      .mockReturnValue(EditorSelection.cursor(pos));

  // 在 mermaid 下面的空行向上：原生跳过 mermaid，落在公式与 mermaid 之间的空行；改成走进 mermaid，落在它的末尾
  at(fenceEnd + 1);
  nativeTo(imgEnd + 1);
  expect(enterSkippedBlock(false)(view)).toBe(true);
  expect(view.state.selection.main.head).toBe(fenceEnd);

  // 在公式上面的空行向下：原生跳过公式，落在两块之间的空行；改成走进公式，落在源码的开头
  at(img - 1);
  nativeTo(imgEnd + 1);
  expect(enterSkippedBlock(true)(view)).toBe(true);
  expect(view.state.selection.main.head).toBe(img);

  // 一次跳过两块：走进离自己最近的那一块（向上是 mermaid，不是公式）
  at(fenceEnd + 1);
  nativeTo(img - 1);
  expect(enterSkippedBlock(false)(view)).toBe(true);
  expect(view.state.selection.main.head).toBe(fenceEnd);
  at(img - 1);
  nativeTo(fenceEnd + 1);
  expect(enterSkippedBlock(true)(view)).toBe(true);
  expect(view.state.selection.main.head).toBe(img);

  // 原生移动没有跳过任何折叠的块，或选了一段文字：不接管
  at(0);
  nativeTo(1);
  expect(enterSkippedBlock(true)(view)).toBe(false);
  // 选了一段文字（Shift+方向键之外的方向键本来就会取消选区）：不接管，哪怕原生移动跳过了块
  view.dispatch({ selection: { anchor: img - 1, head: img - 2 } });
  nativeTo(imgEnd + 1);
  expect(enterSkippedBlock(true)(view)).toBe(false);
});

test("Ctrl+点击打开链接：网址只放行 http(s) 与 mailto，wikilink 回调目标；直接点击不动", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const wiki = vi.fn();
  const view = mount(
    "见[说明](https://a.b/c)、[坏](javascript:alert(1))与[[设计|别名]]",
    wiki,
  );
  const click = (sel: string, ctrlKey: boolean) =>
    view.dom
      .querySelector(sel)
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey }));
  click(".cm-link", false);
  click(".cm-wikilink", false);
  expect(open).not.toHaveBeenCalled();
  expect(wiki).not.toHaveBeenCalled();
  click(".cm-link", true);
  expect(open).toHaveBeenCalledWith(
    "https://a.b/c",
    "_blank",
    "noopener,noreferrer",
  );
  click(".cm-wikilink", true);
  expect(wiki).toHaveBeenCalledWith("设计");
  // 第二个链接是 javascript: ：不打开
  open.mockClear();
  view.dom
    .querySelectorAll(".cm-link")[1]
    ?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
  expect(open).not.toHaveBeenCalled();
});
