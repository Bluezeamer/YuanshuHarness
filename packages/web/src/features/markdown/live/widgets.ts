// 渲染态里的块与行内小部件：属性块、图片、mermaid 图、公式。`eq` 按内容判相等：
// 内容没变就留着原来的 DOM（图片不重新载入、图表不重新渲染）。
import { type EditorView, WidgetType } from "@codemirror/view";
import { createElement, type ReactNode } from "react";
import { FrontmatterBlock } from "../FrontmatterBlock";
import { type Property, parseProperties } from "../frontmatter";
import { ImageBlock } from "../ImageBlock";
import type { ImageBase } from "../imageRef";
import { Mermaid } from "../Mermaid";
import { ReactWidget } from "./ReactWidget";

/** frontmatter：折叠成属性清单。点它就是把光标放进去，源码随之露出 */
export class FrontmatterWidget extends ReactWidget {
  protected readonly tag = "div";
  protected readonly cls = "cm-props";
  readonly properties: Property[];
  constructor(readonly source: string) {
    super();
    this.properties = parseProperties(source);
  }
  eq(o: FrontmatterWidget): boolean {
    return o.source === this.source;
  }
  protected content(): ReactNode {
    return createElement(FrontmatterBlock, { properties: this.properties });
  }
  get estimatedHeight(): number {
    return this.properties.length * 24 + 24;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

/** 图片：行内小部件，放在它的源码前面（源码隐藏或露出都不影响它） */
export class ImageWidget extends ReactWidget {
  protected readonly tag = "span";
  protected readonly cls = "cm-img";
  private readonly key: string;
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly base: ImageBase,
  ) {
    super();
    this.key = JSON.stringify([src, alt, base]);
  }
  eq(o: ImageWidget): boolean {
    return o.key === this.key;
  }
  protected content(): ReactNode {
    return createElement(ImageBlock, {
      src: this.src,
      alt: this.alt,
      base: this.base,
    });
  }
  // 点击要交给图片自己（放大），不让编辑器把它当成点在文字上
  ignoreEvent(): boolean {
    return true;
  }
}

/** ```mermaid 围栏：渲染成图 */
export class MermaidWidget extends ReactWidget {
  protected readonly tag = "div";
  protected readonly cls = "cm-mermaid";
  constructor(readonly code: string) {
    super();
  }
  eq(o: MermaidWidget): boolean {
    return o.code === this.code;
  }
  protected content(): ReactNode {
    return createElement(Mermaid, {
      code: this.code,
      className: "cm-mermaid-body",
      errorClassName: "cm-mermaid-err",
    });
  }
  get estimatedHeight(): number {
    return 240;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

/** 公式：排版结果回来之前显示 TeX 原文，加载失败（离线）就一直是原文 */
export class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    /** 独占一块的公式（居中）；否则是行内 */
    readonly display: boolean,
  ) {
    super();
  }
  eq(o: MathWidget): boolean {
    return o.tex === this.tex && o.display === this.display;
  }
  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.display ? "div" : "span");
    el.className = this.display ? "cm-math-block" : "cm-math-inline";
    el.textContent = this.tex;
    import("../texRender").then(
      ({ texToHtml }) => {
        el.innerHTML = texToHtml(this.tex, this.display);
        el.classList.add("is-typeset");
        view.requestMeasure();
      },
      () => {},
    );
    return el;
  }
  get estimatedHeight(): number {
    return this.display ? 56 : -1;
  }
  ignoreEvent(): boolean {
    return false;
  }
}
