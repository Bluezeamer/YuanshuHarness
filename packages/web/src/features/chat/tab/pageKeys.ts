// 输入框聚焦时的 PageUp / PageDown：默认被 textarea 吃掉（移动光标），这里转给对话流滚动。

export interface PageKeyEvent {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
}

interface Box {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/**
 * 要让对话流滚多少（负数向上）；不该转发（别的键、带修饰键、输入法选词、输入框自己还能往该方向滚）返回 null。
 * 输入框内容超过一屏时它自己先滚，滚到头 / 尾再按才转发给对话流。
 */
export function pageScrollDelta(
  e: PageKeyEvent,
  box: Box,
  stream: { clientHeight: number },
): number | null {
  if (e.key !== "PageUp" && e.key !== "PageDown") return null;
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.isComposing)
    return null;
  const up = e.key === "PageUp";
  const scrolls = box.scrollHeight > box.clientHeight;
  if (scrolls) {
    if (up && box.scrollTop > 0) return null;
    if (!up && box.scrollTop + box.clientHeight < box.scrollHeight - 1)
      return null;
  }
  const step = Math.round(stream.clientHeight * 0.9);
  return up ? -step : step;
}
