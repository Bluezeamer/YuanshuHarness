// 「定时运行」内置段（schedule.md §5）：我们生成的英文说明，用户不可改。只有任务运行出来、还没转正的会话才有。
// 它进冻结物；用户在会话里发话转正后，这一段就不再渲染，靠状态通知里的「段已变化」告诉模型。

export const SCHEDULED_TAG = "scheduled";

export interface ScheduledInput {
  /** 任务给这次运行的时间上限（分钟）；不知道就不写。 */
  maxMinutes: number | null;
  /** 会话有 request_permission */
  canAppeal: boolean;
}

export function scheduledSection(i: ScheduledInput): string {
  return [
    "This is a scheduled run: the scheduler started it, not a person.",
    "- Nobody can answer questions or approve actions. Anything that needs approval is refused, so do not wait for a person: carry on with what is allowed.",
    "- Your final reply is delivered to the user. Say what you did, and list every action that was refused and what permission was missing.",
    "- You cannot create or change scheduled tasks.",
    ...(i.maxMinutes === null
      ? []
      : [
          `- You have at most ${i.maxMinutes} minutes; after that the run is stopped.`,
        ]),
    ...(i.canAppeal
      ? [
          "- If a refused action is something the task instructions really require, request_permission asks a reviewer once for that exact call.",
        ]
      : []),
  ].join("\n");
}
