// 把 React 组件挂进 CodeMirror 的小部件（图片、mermaid、属性块用现成的组件）。
import { WidgetType } from "@codemirror/view";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

// 根记在 DOM 上而不是小部件对象上：`eq` 判等时 CodeMirror 留着旧的 DOM、换成新的小部件对象，
// 销毁时调用的是新对象的 destroy(dom)，对象上记的根就找不到了。
const roots = new WeakMap<HTMLElement, Root>();

export abstract class ReactWidget extends WidgetType {
  protected abstract readonly tag: "div" | "span";
  protected abstract readonly cls: string;
  protected abstract content(): ReactNode;

  toDOM(): HTMLElement {
    const el = document.createElement(this.tag);
    el.className = this.cls;
    const root = createRoot(el);
    roots.set(el, root);
    root.render(this.content());
    return el;
  }

  destroy(dom: HTMLElement): void {
    const root = roots.get(dom);
    roots.delete(dom);
    // 小部件常在 React 自己的更新里被销毁，同步卸载会报「渲染期间卸载」
    if (root) queueMicrotask(() => root.unmount());
  }
}
