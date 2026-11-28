// send_file 的工具结果 → 交给用户的文件：结果里的 `[attach_file]` 标记行就是附件引用，
// 格式是服务端 session/attachments.ts 的跨端契约（IM 连接件解析的是同一行）。纯函数，对话流用。

import type { MessageAttachment } from "../../../api";
import type { ToolRow } from "./toolRows";

export const SEND_FILE_TOOL = "send_file";

// 与服务端 ATTACHMENT_LINE 同形：host 恒为 ys，path 在 /attachments/ 下，括号里是「类型, 体积」。
const MARKER =
  /^\[attach_file\] host="ys" path="\/attachments\/([^"\n]+)" \(([^,()\n]+), ([^()\n]+)\)$/;

/** 落盘文件名去掉 8 位随机前缀就是展示名（同服务端 attachmentNameOfPath）。 */
const nameOfPath = (rel: string): string => {
  const base = rel.split("/").at(-1) ?? rel;
  return base.replace(/^[0-9a-f]{8}-/, "") || base;
};

/** 成功的 send_file 调用交给用户的文件；别的工具、没跑完或失败的行没有。 */
export function deliveredOf(row: ToolRow): MessageAttachment[] {
  if (row.name !== SEND_FILE_TOOL || row.status !== "ok" || !row.output)
    return [];
  return row.output.split("\n").flatMap((line): MessageAttachment[] => {
    const m = MARKER.exec(line);
    if (!m) return [];
    const rel = m[1] as string;
    return [
      {
        name: nameOfPath(rel),
        mime: (m[2] as string).trim(),
        sizeText: (m[3] as string).trim(),
        // 附件接口沿用相对路径写法
        path: `./${rel}`,
      },
    ];
  });
}

export type RunPart =
  | { kind: "tools"; rows: ToolRow[] }
  | { kind: "files"; id: string; attachments: MessageAttachment[] };

/** 一串工具行拆成「普通工具」与「交给用户的文件」，顺序不变；文件不进折叠的分组，直接露出来。 */
export function splitDelivered(rows: readonly ToolRow[]): RunPart[] {
  const parts: RunPart[] = [];
  for (const row of rows) {
    const attachments = deliveredOf(row);
    if (attachments.length > 0) {
      parts.push({ kind: "files", id: row.id, attachments });
      continue;
    }
    const last = parts.at(-1);
    if (last?.kind === "tools") last.rows.push(row);
    else parts.push({ kind: "tools", rows: [row] });
  }
  return parts;
}
