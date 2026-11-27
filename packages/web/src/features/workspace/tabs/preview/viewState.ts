// 预览标签的视图状态：显示方式（渲染态 / 源码）、编辑器的光标与滚动位置。属于某个文件（at），路径对得上才恢复。
// mode 为 null 表示没选过，用该类文件的默认（Markdown 默认渲染态，其余默认源码）。
export type PreviewMode = "rendered" | "source";

export interface PreviewView {
  at: string;
  mode: PreviewMode | null;
  caret: number;
  /** 视口顶端那一行的位置与偏移，见 mountEditor 的 EditorPos */
  anchor: number;
  off: number;
}

const nonNeg = (n: unknown): number =>
  typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : 0;

export const parsePreviewView = (v: unknown): PreviewView | null => {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Partial<PreviewView>;
  if (typeof o.at !== "string") return null;
  return {
    at: o.at,
    mode: o.mode === "rendered" || o.mode === "source" ? o.mode : null,
    caret: nonNeg(o.caret),
    anchor: nonNeg(o.anchor),
    off: typeof o.off === "number" && Number.isFinite(o.off) ? o.off : 0,
  };
};
