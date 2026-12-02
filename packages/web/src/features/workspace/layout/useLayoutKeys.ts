// 布局快捷键的监听（键位在 app/keys 的动作表里，scope 为 layout 的那些，设置页里可改）：挂在 window 的捕获阶段，
// 焦点在终端、浏览器画面、输入框里也照常生效，不会传给它们；有弹窗 / 菜单开着、或 enabled 为假（设置页、应用页盖在上面）时不响应。
import { type RefObject, useEffect, useRef } from "react";
import { type ActionId, matchKey } from "../../../app/keys";
import { hasOpenLayer } from "../../../ui/overlay";
import { isMac } from "../../../ui/platform";
import { useLayoutStore } from "../layoutContext";
import { findPane } from "../model/l2";
import type { Pane } from "../model/types";
import { focusTabInput } from "../tabs/tabFocus";
import { useCloseActions } from "../tabs/terminal/wiring";
import { type Box, type Dir, neighbor, ownsArrows } from "./layoutKeys";
import { createTabTrail } from "./tabTrail";

const FOCUS_DIR: Partial<Record<ActionId, Dir>> = {
  "pane.focus.left": "left",
  "pane.focus.right": "right",
  "pane.focus.up": "up",
  "pane.focus.down": "down",
};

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
    // 每个窗格上一个用过的标签（Alt+` 来回切）：文档一变就记一笔
    const trail = createTabTrail();
    const watch = () => {
      const st = store.getState();
      trail.observe(st.workspaceId, st.doc.windows);
    };
    watch();
    const unwatch = store.subscribe(watch);

    // 切到窗格里的某个标签：键盘焦点跟过去（对话输入框、终端、编辑器直接能打字）
    const goTab = (pane: Pane, tid: string | undefined) => {
      if (tid === undefined) return;
      if (tid !== pane.active) store.activateTab(pane.pid, tid);
      focusPaneDom(wrap, pane.pid, tid);
    };

    const onKey = (e: KeyboardEvent) => {
      const hit = matchKey(e, "layout");
      if (!hit || hasOpenLayer()) return;
      const dir = FOCUS_DIR[hit.id];
      if (dir && ownsArrows(e.target, isMac(navigator.platform))) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return; // 按住不放不连续触发（关标签尤其）
      const n = hit.n ?? 1;
      if (hit.id === "window.switch") {
        store.switchWindow(n - 1);
        return;
      }
      const { windows } = store.getState().doc;
      const win = windows.list[windows.active];
      const pane = win && findPane(win, win.focus);
      if (!win || !pane) return;
      if (hit.id === "tab.close") {
        void close.current(pane.pid, pane.active);
      } else if (hit.id === "tab.switch") {
        if (store.activateTabAt(pane.pid, n - 1))
          goTab(pane, pane.tabs[n - 1]?.id);
      } else if (hit.id === "tab.last") {
        goTab(pane, trail.previous(pane) ?? undefined);
      } else if (hit.id === "tab.prev" || hit.id === "tab.next") {
        const at = pane.tabs.findIndex((t) => t.id === pane.active);
        const step = hit.id === "tab.next" ? 1 : -1;
        const to = (at + step + pane.tabs.length) % pane.tabs.length;
        goTab(pane, pane.tabs[to]?.id);
      } else if (dir) {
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
        const next = neighbor(boxes, win.focus, dir);
        if (next) {
          store.focusPane(next);
          focusPaneDom(wrap, next, findPane(win, next)?.active);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      unwatch();
    };
  }, [enabled, store, wrap]);
}
