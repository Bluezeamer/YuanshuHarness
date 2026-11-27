// 工作区布局的快捷键（纯函数）：Alt+W 关当前标签、Alt+方向键聚焦邻近窗格、Alt+1…6 切到第 N 个窗口。
// 用 e.code 认键：macOS 上 Option+W 的 e.key 是 "∑"，数字键是 "¡™£¢"。
// 全局的 mod+K 等在 app/shell/shortcuts.ts；这里的键落在布局里，监听挂在 L2View（useLayoutKeys）。

export type Dir = "left" | "right" | "up" | "down";

export type LayoutKey =
  | { kind: "closeTab" }
  | { kind: "focusPane"; dir: Dir }
  | { kind: "window"; index: number };

export interface KeyLike {
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

const ARROWS: Record<string, Dir> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

/** 只有 Alt（Option）参与才算；Ctrl+Alt 在 Windows 上是 AltGr，留给输入字符 */
export function matchLayoutKey(e: KeyLike): LayoutKey | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  if (e.code === "KeyW") return { kind: "closeTab" };
  const dir = ARROWS[e.code];
  if (dir) return { kind: "focusPane", dir };
  const n = /^Digit([1-6])$/.exec(e.code);
  if (n) return { kind: "window", index: Number(n[1]) - 1 };
  return null;
}

/**
 * 方向键该让给文本控件自己处理的地方：macOS 上 Option+←→ 在输入框里是按词跳。
 * 其余地方方向键一律聚焦窗格——包括 CodeMirror（它的 Alt+方向键是移动行、按语法跳）：
 * 键盘焦点会被送进编辑器，要是方向键在里面又被编辑器吃掉，就出不来了。
 */
export function ownsArrows(target: EventTarget | null, mac: boolean): boolean {
  return (
    mac &&
    target instanceof Element &&
    target.closest("input, textarea") !== null
  );
}

export interface Box {
  pid: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * 从 from 窗格往 dir 方向最近的窗格：它在这一侧、且与 from 在垂直方向上有重叠；
 * 同样近时取重叠更长的。没有（已在最边上）返回 null。
 */
export function neighbor(
  boxes: readonly Box[],
  from: string,
  dir: Dir,
): string | null {
  const me = boxes.find((b) => b.pid === from);
  if (!me) return null;
  const sideways = dir === "left" || dir === "right";
  let best: { pid: string; gap: number; overlap: number } | null = null;
  for (const b of boxes) {
    if (b.pid === from) continue;
    const gap =
      dir === "right"
        ? b.left - me.right
        : dir === "left"
          ? me.left - b.right
          : dir === "down"
            ? b.top - me.bottom
            : me.top - b.bottom;
    if (gap < -1) continue; // 不在这一侧（1px 的取整误差放过）
    const overlap = sideways
      ? Math.min(me.bottom, b.bottom) - Math.max(me.top, b.top)
      : Math.min(me.right, b.right) - Math.max(me.left, b.left);
    if (overlap <= 0) continue;
    if (
      !best ||
      gap < best.gap - 1 ||
      (Math.abs(gap - best.gap) <= 1 && overlap > best.overlap)
    )
      best = { pid: b.pid, gap, overlap };
  }
  return best?.pid ?? null;
}
