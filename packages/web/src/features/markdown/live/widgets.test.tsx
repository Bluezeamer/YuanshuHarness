import { EditorState, type Extension, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";
import { act, waitFor } from "@testing-library/react";
import { createElement, useEffect } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { liveDecorations } from "./decorate";
import { liveMarkdown } from "./language";
import { ReactWidget } from "./ReactWidget";
import {
  FrontmatterWidget,
  ImageWidget,
  MathWidget,
  MermaidWidget,
} from "./widgets";

const views: EditorView[] = [];
const mount = (doc: string, extensions: Extension[] = []) => {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        liveMarkdown({ wikilinks: false }),
        liveDecorations({ profile: "doc" }),
        ...extensions,
      ],
    }),
  });
  views.push(view);
  return view;
};
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

const unmounted = vi.fn();
function Probe() {
  useEffect(() => unmounted, []);
  return createElement("i", null, "probe");
}
class ProbeWidget extends ReactWidget {
  protected readonly tag = "div";
  protected readonly cls = "probe";
  protected content() {
    return createElement(Probe);
  }
  eq(): boolean {
    return true;
  }
}
// 文档里有「!」就在开头放一个小部件；每次重建都是新的小部件对象
const probes = StateField.define<DecorationSet>({
  create: (s) => build(s.doc.toString()),
  update: (_, tr) => build(tr.state.doc.toString()),
  provide: (f) => EditorView.decorations.from(f),
});
const build = (doc: string): DecorationSet =>
  doc.includes("!")
    ? Decoration.set([
        Decoration.widget({ widget: new ProbeWidget(), block: true }).range(0),
      ])
    : Decoration.none;

test("React 小部件：判等相同时留着旧 DOM，之后销毁仍要卸载它的 React 根", async () => {
  unmounted.mockClear();
  const view = mount("!", [probes]);
  await act(async () => {});
  expect(view.dom.querySelectorAll(".probe i")).toHaveLength(1);
  // 重建出一个新的（判等相同的）小部件对象：DOM 不换
  const dom = view.dom.querySelector(".probe");
  await act(async () => {
    view.dispatch({ changes: { from: 1, insert: "!" } });
  });
  expect(view.dom.querySelector(".probe")).toBe(dom);
  expect(unmounted).not.toHaveBeenCalled();
  // 小部件没了：卸载发生在微任务里
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: 2, insert: "" } });
  });
  await act(async () => {});
  expect(view.dom.querySelector(".probe")).toBeNull();
  expect(unmounted).toHaveBeenCalledTimes(1);
});

test("公式小部件：先显示 TeX 原文，加载后换成排版结果；整块的居中", async () => {
  const view = mount("有 $a^2$ 在\n\n$$\nx\n$$\n");
  const inline = view.dom.querySelector(".cm-math-inline");
  const block = view.dom.querySelector(".cm-math-block");
  expect(inline?.textContent).toBe("a^2");
  expect(block?.textContent).toBe("x");
  await waitFor(() => {
    expect(
      view.dom.querySelector(".cm-math-inline.is-typeset .katex"),
    ).toBeTruthy();
    expect(
      view.dom.querySelector(".cm-math-block.is-typeset .katex-display"),
    ).toBeTruthy();
  });
});

test("frontmatter 折叠成属性块：键与值各一格", async () => {
  const view = mount("---\nname: demo\ndescription: 一句话\n---\n\n正文");
  await act(async () => {});
  const keys = [...view.dom.querySelectorAll(".cm-props dt")].map(
    (e) => e.textContent,
  );
  const values = [...view.dom.querySelectorAll(".cm-props dd")].map(
    (e) => e.textContent,
  );
  expect(keys).toEqual(["name", "description"]);
  expect(values).toEqual(["demo", "一句话"]);
  // 源码不在界面上
  expect(view.dom.textContent).not.toContain("---");
});

test("小部件按内容判相等：内容没变才留着旧 DOM（图不重新载入、图表不重新渲染）", () => {
  const base = { kind: "file", env: "local", dir: "/w" } as const;
  const img = new ImageWidget("a.png", "图", base);
  expect(img.eq(new ImageWidget("a.png", "图", base))).toBe(true);
  expect(img.eq(new ImageWidget("b.png", "图", base))).toBe(false);
  expect(img.eq(new ImageWidget("a.png", "图", { ...base, dir: "/v" }))).toBe(
    false,
  );
  expect(new MermaidWidget("graph TD").eq(new MermaidWidget("graph TD"))).toBe(
    true,
  );
  expect(new MermaidWidget("graph TD").eq(new MermaidWidget("graph LR"))).toBe(
    false,
  );
  expect(new MathWidget("x", true).eq(new MathWidget("x", false))).toBe(false);
  expect(new MathWidget("x", true).eq(new MathWidget("y", true))).toBe(false);
  const fm = "---\na: b\n---";
  expect(new FrontmatterWidget(fm).eq(new FrontmatterWidget(fm))).toBe(true);
  expect(
    new FrontmatterWidget(fm).eq(new FrontmatterWidget("---\na: c\n---")),
  ).toBe(false);
});
