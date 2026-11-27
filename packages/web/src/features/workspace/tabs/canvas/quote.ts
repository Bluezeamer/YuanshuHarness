// 笔记 / 卡片「添加到对话」要带给 agent 的东西：内容，加上来源标签 `主机名:绝对路径:Lx-Ly`（与对话里的划选引用同一写法）。
import { fileLabel } from "../../../chat";
import { joinPath } from "../files/paths";

export interface LineRange {
  from: number;
  to: number;
}

/** 笔记或卡片文件（路径相对 `.canvas/`）的来源标签；没有行号区间就只写路径 */
export function canvasFileLabel(
  hostName: string,
  dir: string,
  path: string,
  lines: LineRange | null,
): string {
  const abs = joinPath(joinPath(dir, ".canvas"), path);
  return lines
    ? fileLabel(hostName, abs, lines.from, lines.to)
    : `${hostName}:${abs}`;
}

/** 整个文件的行号区间（末尾的换行不算一行） */
export const wholeLines = (source: string): LineRange => ({
  from: 1,
  to: source.replace(/\n$/, "").split("\n").length,
});
