// 对话流里的定时唤醒卡片：沿用系统回执的样子，一行说明「哪个任务把本会话唤醒了」，下面补提示词的第一行。

import type { ScheduleNotice } from "../../../api";
import { firstLine, fmtClock } from "./format";
import { Receipt } from "./Receipt";

export function ScheduleNoticeCard({
  schedule,
  ts,
}: {
  schedule: ScheduleNotice;
  ts: string;
}) {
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
}
