// 布局快捷键的监听（键位见 layoutKeys.ts）：挂在 window 的捕获阶段，焦点在终端、浏览器画面、
// 输入框里也照常生效，不会传给它们；有弹窗 / 菜单开着、或 enabled 为假（设置页、应用页盖在上面）时不响应。
import { type RefObject, useEffect, useRef } from "react";
import { hasOpenLayer } from "../../../ui/overlay";
import { isMac } from "../../../ui/platform";
import { useLayoutStore } from "../layoutContext";
import { findPane } from "../model/l2";
import { focusTabInput } from "../tabs/tabFocus";
import { useCloseActions } from "../tabs/terminal/wiring";
import { type Box, matchLayoutKey, neighbor, ownsArrows } from "./layoutKeys";

/**
 * 把键盘焦点交给窗格（F6 与方向键聚焦共用）：当前标签登记了输入焦点（对话输入框、终端、文件编辑器）
 * 就落在那里，直接能打字；否则落在它的页签按钮上。tabId 是窗格当前选中的标签。
 */
export const focusPaneDom = (
  wrap: RefObject<HTMLElement | null>,
  pid: string,
  tabId: string | undefined,
) =>
  requestAnimationFrame(() => {
    if (tabId !== undefined && focusTabInput(tabId)) return;
    wrap.current
      ?.querySelector<HTMLElement>(
        `[data-pid="${pid}"] [role="tab"][aria-selected="true"]`,
      )
      ?.focus();
  });

export function useLayoutKeys(
  wrap: RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  const store = useLayoutStore();
  const { closeTab } = useCloseActions();
  const close = useRef(closeTab);
  close.current = closeTab;

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const k = matchLayoutKey(e);
      if (!k || hasOpenLayer()) return;
      if (
        k.kind === "focusPane" &&
        ownsArrows(e.target, isMac(navigator.platform))
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return; // 按住不放不连续关标签
      const { windows } = store.getState().doc;
      const win = windows.list[windows.active];
      if (k.kind === "window") {
        store.switchWindow(k.index);
      } else if (!win) {
        return;
      } else if (k.kind === "closeTab") {
        const pane = findPane(win, win.focus);
        if (pane) void close.current(pane.pid, pane.active);
      } else {
        const boxes = [
          ...(wrap.current?.querySelectorAll<HTMLElement>("[data-pid]") ?? []),
        ].map((el): Box => {
          const r = el.getBoundingClientRect();
          return {
            pid: el.dataset.pid as string,
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
          };
        });
        const next = neighbor(boxes, win.focus, k.dir);
        if (next) {
          store.focusPane(next);
          focusPaneDom(wrap, next, findPane(win, next)?.active);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [enabled, store, wrap]);
}
