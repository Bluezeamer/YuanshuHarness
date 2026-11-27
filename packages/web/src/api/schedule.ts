// 定时任务（schedule.md）：对话流里的唤醒卡片，由服务端的 yuanshu.schedule 消息带来。

/** 一张唤醒卡片：哪个任务、应在何时触发、提示词是什么。 */
export interface ScheduleNotice {
  taskId: string;
  taskName: string;
  /** 应触发的时间（ISO） */
  dueAt: string;
  prompt: string;
}

/** 实时到达的与历史里读到的卡片靠它认出是同一张。 */
export const scheduleNoticeKey = (n: ScheduleNotice): string =>
  `schedule:${n.taskId}@${n.dueAt}`;
