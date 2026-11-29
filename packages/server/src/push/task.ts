// 定时任务的推送（schedule.md §8）：哪次运行该推什么、正文放什么。不看设备的会话偏好：开不开由任务自己的 notify 定。
import type { TaskRecord, TaskRun } from "../schedule/types.js";
import type { PushKind } from "./payload.js";

export type TaskPushKind = Extract<
  PushKind,
  "task_done" | "task_failed" | "task_denied" | "task_paused"
>;

// 运行失败而被自动暂停的几种原因；user（用户自己暂停）与 completed（一次性任务跑完）不算
const AUTO_PAUSED = new Set([
  "failures",
  "target-gone",
  "workspace-gone",
  "app-removed",
]);

const SUMMARY_MAX = 100;

/**
 * 这次运行要不要推、推哪一类。failure：失败 / 超时、有被拒的动作、任务被自动暂停；
 * done：以上全部再加每次成功；none：不推。跳过、错过、被中断的运行不推。
 */
export function taskPushKind(
  task: Pick<TaskRecord, "notify" | "pausedReason">,
  run: Pick<TaskRun, "status" | "denials">,
): TaskPushKind | null {
  if (task.notify === "none") return null;
  const failed = run.status === "failed" || run.status === "timeout";
  if (
    failed &&
    task.pausedReason !== null &&
    AUTO_PAUSED.has(task.pausedReason)
  )
    return "task_paused";
  if (failed) return "task_failed";
  if (run.status !== "succeeded") return null;
  if (run.denials.length > 0) return "task_denied";
  return task.notify === "done" ? "task_done" : null;
}

/**
 * 通知正文：会话任务取最后一条助手消息的开头（它是模型写给用户的回复）；设了交付的脚本任务取脚本打印的输出（就是交付进会话的
 * 那段文字，最多 max 个字符）；其余脚本任务只写退出码，不转发整段日志；唤醒没有正文。
 */
export function taskPushBody(
  task: Pick<TaskRecord, "kind" | "spec">,
  run: Pick<TaskRun, "summary" | "exitCode" | "status">,
  max = SUMMARY_MAX,
): string {
  if (task.kind === "session")
    return Array.from(run.summary.trim()).slice(0, SUMMARY_MAX).join("");
  if (
    task.kind === "script" &&
    "deliver" in task.spec &&
    task.spec.deliver &&
    run.status === "succeeded" &&
    run.summary.trim() !== ""
  )
    return Array.from(run.summary.trim()).slice(0, max).join("");
  if (task.kind === "script" && run.exitCode !== null)
    return `exit code ${run.exitCode}`;
  return "";
}
