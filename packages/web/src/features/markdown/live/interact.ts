// 渲染态里的交互：输入法组词与鼠标按下期间冻结装饰重建、Ctrl（Mac 上是 ⌘）加点击打开链接、点块级小部件露出源码。
// 冻结的原因：组词时重建装饰会让浏览器认为内容被改，组词中途乱码、光标乱跳（CodeMirror 的更新日志里这类修复很多）；
// 点标题时 `# ` 立刻露出、文字在鼠标下右移，会被浏览器当成一次微小的拖选，所以鼠标按下（捕获阶段，早于编辑器自己的处理）到抬起后约 100ms 都不重建。
import { type Extension, Prec } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { setFrozen } from "./decorate";

const POINTER_TAIL_MS = 100;

const alive = (view: EditorView) => view.dom.isConnected;

export interface InteractOptions {
  /** Ctrl+点击 `[[目标]]`：目标是原文里写的那一段 */
  onOpenWikilink?: (target: string) => void;
}

const pointerFreeze = ViewPlugin.fromClass(
  class {
    timer: ReturnType<typeof setTimeout> | undefined;
    constructor(readonly view: EditorView) {
      view.contentDOM.addEventListener("pointerdown", this.down, true);
    }
    down = () => {
      clearTimeout(this.timer);
      this.view.dispatch({ effects: setFrozen.of({ pointer: true }) });
      addEventListener("pointerup", this.up, { once: true, capture: true });
      addEventListener("pointercancel", this.up, { once: true, capture: true });
    };
    up = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (alive(this.view))
          this.view.dispatch({ effects: setFrozen.of({ pointer: false }) });
      }, POINTER_TAIL_MS);
    };
    destroy() {
      clearTimeout(this.timer);
      this.view.contentDOM.removeEventListener("pointerdown", this.down, true);
      removeEventListener("pointerup", this.up, true);
      removeEventListener("pointercancel", this.up, true);
    }
  },
);

/**
 * 方向键上下会整个跳过被块替换藏起来的行（折叠着的图、公式、mermaid 源码，属性块）：光标走不进去，源码就露不出来。
 * 原生移动落在藏起来的块的另一侧时，改成走进最近的那一块（向上落在它的末尾、向下落在开头），源码随之展开。
 */
export const enterSkippedBlock =
  (forward: boolean) =>
  (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty) return false;
    const target = view.moveVertically(sel, forward).head;
    const [a, b] = forward ? [sel.head, target] : [target, sel.head];
    let hit: { from: number; to: number } | null = null;
    for (const d of view.state.facet(EditorView.decorations)) {
      (typeof d === "function" ? d(view) : d).between(
        a,
        b,
        (from, to, deco) => {
          if (to <= from || !deco.spec.block) return;
          const nearer = forward
            ? from < (hit?.from ?? b + 1)
            : to > (hit?.to ?? -1);
          if (nearer) hit = { from, to };
        },
      );
    }
    if (!hit) return false;
    const { from, to } = hit as { from: number; to: number };
    view.dispatch({
      selection: { anchor: forward ? from : to },
      scrollIntoView: true,
      userEvent: "select",
    });
    return true;
  };

// 属性块、整块公式、mermaid：点它们要露出源码
const BLOCK_WIDGET = ".cm-props, .cm-math-block, .cm-mermaid";

const linkOf = (e: MouseEvent) =>
  (e.ctrlKey || e.metaKey) && e.target instanceof Element
    ? e.target.closest<HTMLElement>("[data-href], [data-wiki]")
    : null;

export function liveInteractions({
  onOpenWikilink,
}: InteractOptions): Extension {
  return [
    pointerFreeze,
    Prec.high(
      keymap.of([
        { key: "ArrowUp", run: enterSkippedBlock(false) },
        { key: "ArrowDown", run: enterSkippedBlock(true) },
      ]),
    ),
    EditorView.domEventHandlers({
      compositionstart(_e, view) {
        view.dispatch({ effects: setFrozen.of({ composing: true }) });
        return false;
      },
      compositionend(_e, view) {
        // 内容在 compositionend 之后才落进文档：晚一拍再解冻重建
        setTimeout(() => {
          if (alive(view))
            view.dispatch({ effects: setFrozen.of({ composing: false }) });
        }, 0);
        return false;
      },
      // Ctrl+点击是打开链接，不是加光标
      mousedown(e, view) {
        if (linkOf(e)) {
          e.preventDefault();
          return true;
        }
        // CodeMirror 对块级小部件的点击会挪到相邻的文字行（有时是文档末尾），光标进不了小部件对应的源码；这里直接放到它的开头
        const block =
          e.button === 0 && e.target instanceof Element
            ? e.target.closest(BLOCK_WIDGET)
            : null;
        if (!block) return false;
        view.dispatch({ selection: { anchor: view.posAtDOM(block) } });
        view.focus();
        return true;
      },
      click(e) {
        const el = linkOf(e);
        if (!el) return false;
        e.preventDefault();
        const { href, wiki } = el.dataset;
        if (wiki !== undefined) onOpenWikilink?.(wiki);
        else if (href && /^(?:https?:|mailto:)/i.test(href))
          window.open(href, "_blank", "noopener,noreferrer");
        return true;
      },
    }),
  ];
}
