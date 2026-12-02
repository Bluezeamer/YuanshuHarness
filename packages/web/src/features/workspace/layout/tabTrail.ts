// 各窗格「上一个用过的标签」：Alt+` 在当前窗格里来回切要用。只在内存里，刷新后重新开始记。
// 每次布局文档变化时 observe 一遍：窗格的当前标签换了，旧的那个就成了「上一个」；
// 切到上一个之后它自己又会被记成新的「上一个」，所以连按就是两个标签互换。
// 换了工作区整份清空：窗格 id、标签 id 在不同工作区里会重名。
import { panesOf } from "../model/l2";
import type { Pane, WindowState } from "../model/types";

export interface TabTrail {
  observe(workspaceId: string | null, windows: WindowState): void;
  /** 窗格里上一个用过、且还开着的标签 id；没有返回 null */
  previous(pane: Pane): string | null;
}

export function createTabTrail(): TabTrail {
  let owner: string | null = null;
  let seen = new Map<string, { cur: string; prev: string | null }>();
  return {
    observe(workspaceId, windows) {
      if (workspaceId !== owner) {
        owner = workspaceId;
        seen = new Map();
      }
      const next = new Map<string, { cur: string; prev: string | null }>();
      for (const win of windows.list)
        for (const p of panesOf(win)) {
          const was = seen.get(p.pid);
          next.set(
            p.pid,
            !was
              ? { cur: p.active, prev: null }
              : was.cur === p.active
                ? was
                : { cur: p.active, prev: was.cur },
          );
        }
      seen = next;
    },
    previous(pane) {
      const prev = seen.get(pane.pid)?.prev;
      return prev && pane.tabs.some((t) => t.id === prev) ? prev : null;
    },
  };
}
