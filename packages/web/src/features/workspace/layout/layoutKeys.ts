// 工作区布局快捷键用到的纯函数：邻近窗格的几何判定、输入框里方向键归谁。
// 键位本身（Alt+W、Alt+方向键、Alt+数字……）在 app/keys 的动作表里，监听挂在 L2View（useLayoutKeys）。

export type Dir = "left" | "right" | "up" | "down";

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
