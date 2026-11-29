// 对话流里的定时任务卡片：沿用系统回执的样子。唤醒：一行说明「哪个任务把本会话唤醒了」，下面补提示词的第一行；
// 脚本结果交付：一行说明「哪个任务的运行结果」，下面是输出的前几行（完整内容在任务的运行记录里，模型看到的是全文）。

import type { ScheduleNotice } from "../../../api";
import { firstLine, fmtClock, headLines } from "./format";
import { Receipt } from "./Receipt";

/** 卡片里最多显示输出的前这么多行。 */
export const OUTPUT_LINES = 8;

export function ScheduleNoticeCard({
  schedule,
  ts,
}: {
  schedule: ScheduleNotice;
  ts: string;
}) {
  const { delivery } = schedule;
  if (!delivery)
    return (
      <Receipt
        r={{
          kind: "schedule",
          badge: "定时任务",
          text: `「${schedule.taskName}」到点，唤醒了本会话`,
          note: firstLine(schedule.prompt),
          time: fmtClock(ts),
        }}
      />
    );
  const lines = delivery.output.split("\n").length;
  const more =
    lines > OUTPUT_LINES
      ? `只显示前 ${OUTPUT_LINES} 行，共 ${lines} 行`
      : delivery.truncated
        ? "输出较长，只保留了末尾一段"
        : "";
  return (
    <Receipt
      r={{
        kind: "schedule",
        badge: "定时任务",
        text: `「${schedule.taskName}」的运行结果${delivery.wake ? "，唤醒了本会话" : ""}`,
        body: headLines(delivery.output, OUTPUT_LINES),
        note: more === "" ? undefined : `${more}；完整输出见任务的运行记录`,
        time: fmtClock(ts),
      }}
    />
  );
}
