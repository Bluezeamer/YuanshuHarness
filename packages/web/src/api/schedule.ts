// 定时任务（schedule.md）：对话流里的卡片，由服务端的 yuanshu.schedule 消息带来。

/** 脚本任务交付到会话的结果（schedule.md §4）：输出文字，超长时只留末尾。 */
export interface ScheduleDelivery {
  output: string;
  /** 输出超过上限，被截成了末尾一段 */
  truncated: boolean;
  logPath: string | null;
  /** 交付时是否同时唤醒了模型（否 = 只记在对话里） */
  wake: boolean;
}

/** 一张定时任务卡片：唤醒（哪个任务、应在何时触发、提示词是什么），或脚本结果交付（delivery 有值，prompt 为空）。 */
export interface ScheduleNotice {
  taskId: string;
  taskName: string;
  /** 应触发的时间（ISO） */
  dueAt: string;
  prompt: string;
  delivery?: ScheduleDelivery;
}

/** 实时到达的与历史里读到的卡片靠它认出是同一张。 */
export const scheduleNoticeKey = (n: ScheduleNotice): string =>
  `schedule:${n.taskId}@${n.dueAt}`;
