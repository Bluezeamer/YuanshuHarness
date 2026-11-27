// wake 任务的运行（schedule.md §4）：往目标会话注入一条定时消息；注入成功就算成功，
// 被唤醒的那一轮是目标会话自己的对话，不再追踪。
import { PauseTask, type RunContextOf, type RunResult } from "./scheduler.js";
import type { ScheduleNotice } from "./types.js";

export interface WakeRunnerDeps {
  /** 往会话注入消息并触发一轮；会话不存在或已归档返回 false。 */
  wake(
    sessionId: string,
    text: string,
    notice: ScheduleNotice,
  ): Promise<boolean>;
}

export function wakeRunner(deps: WakeRunnerDeps) {
  return async (ctx: RunContextOf<"wake">): Promise<RunResult> => {
    const { task, run } = ctx;
    const { targetSessionId, prompt } = task.spec;
    const text = `Scheduled task "${task.name}" (due ${run.dueAt}):\n\n${prompt}`;
    const woke = await deps.wake(targetSessionId, text, {
      taskId: task.id,
      taskName: task.name,
      dueAt: run.dueAt,
      prompt,
    });
    if (!woke)
      throw new PauseTask(
        "target-gone",
        "The target session no longer exists or is archived.",
      );
    return {
      status: "succeeded",
      sessionId: targetSessionId,
      summary: "Woke the session.",
    };
  };
}
