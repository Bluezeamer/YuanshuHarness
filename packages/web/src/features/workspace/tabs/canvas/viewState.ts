// 画布标签的视图状态（设备相关，存浏览器本地，经 useTabView）：画布的视口（缩放与位置）、笔记的显示方式（渲染 / 源码）。
// 窗格被重挂载（拆分窗格、切窗口、刷新）后据此回到原处；各自记着属于哪块画布 / 哪篇笔记，对不上不恢复。
export interface BoardView {
  board: string;
  x: number;
  y: number;
  zoom: number;
}

export interface NoteMode {
  note: string;
  mode: "rendered" | "source";
}

export interface CanvasView {
  board: BoardView | null;
  note: NoteMode | null;
}

const finite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);

export const parseCanvasView = (v: unknown): CanvasView | null => {
  if (typeof v !== "object" || v === null) return null;
  const o = v as { board?: Partial<BoardView>; note?: Partial<NoteMode> };
  const b = o.board;
  const n = o.note;
  return {
    board:
      b &&
      typeof b.board === "string" &&
      finite(b.x) &&
      finite(b.y) &&
      finite(b.zoom) &&
      b.zoom > 0
        ? { board: b.board, x: b.x, y: b.y, zoom: b.zoom }
        : null,
    note:
      n &&
      typeof n.note === "string" &&
      (n.mode === "rendered" || n.mode === "source")
        ? { note: n.note, mode: n.mode }
        : null,
  };
};
