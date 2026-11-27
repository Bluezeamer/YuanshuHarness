// session 任务的运行（schedule.md §4）：新建一个无人值守的会话，把 prompt 作为普通用户消息发出，
// 会话空闲且名下没有在跑的后台任务与子代理时结束；超过 max_minutes 就中止。
import type { DenialLog } from "../permission/scheduled.js";
import type { RunOutcome, SessionPool, TaskHooks } from "../session/pool.js";
import { serverTimezone } from "./cron.js";
import { PauseTask, type RunContextOf, type RunResult } from "./scheduler.js";
import type { TaskRecord } from "./types.js";

const SUMMARY_MAX = 500;

export interface SessionRunnerDeps {
  pool: Pick<SessionPool, "create" | "get" | "rename" | "isSettled">;
  /** 任务配的工作区还在不在。 */
  workspaceExists(id: string): boolean;
  /** 运行里被拒的动作与申诉的账；运行结束时取走写进运行记录。 */
  denials: Pick<DenialLog, "take">;
  /** 挂在应用上的任务，每次运行自动获得修改该应用的授权（创建任务时已由用户批准）。 */
  grantApp?(sessionId: string, app: string): void;
}

// 「任务名 · 日期时间」：时间按任务自己的时区，一次性任务按 Server 的。
export function runTitle(task: TaskRecord, dueAt: string): string {
  const timeZone =
    "cron" in task.schedule ? task.schedule.timezone : serverTimezone();
  const when = new Date(dueAt)
    .toLocaleString("sv-SE", { timeZone, hour12: false })
    .slice(0, 16);
  return `${task.name} · ${when}`;
}

type Ending = "settled" | "timeout" | "aborted";

export class SessionRunner implements TaskHooks {
  // 在等结局的会话：池里每个会话的一轮结束都会报进来，只认自己跟踪的
  private readonly waiting = new Map<string, (outcome: RunOutcome) => void>();

  constructor(private readonly deps: SessionRunnerDeps) {}

  runEnded(sessionId: string, outcome: RunOutcome): void {
    this.waiting.get(sessionId)?.(outcome);
  }

  async run(ctx: RunContextOf<"session">): Promise<RunResult> {
    const { task, run, signal } = ctx;
    const { spec } = task;
    const { pool } = this.deps;
    if (
      task.workspaceId !== null &&
      !this.deps.workspaceExists(task.workspaceId)
    )
      throw new PauseTask(
        "workspace-gone",
        "The workspace of this task no longer exists.",
      );
    const info = await pool.create({
      ...(task.workspaceId !== null ? { workspaceId: task.workspaceId } : {}),
      config: spec.config,
      ...(spec.promptPresetId !== null
        ? { promptPresetId: spec.promptPresetId }
        : {}),
      modePresetIds: spec.modePresetIds,
      taskId: task.id,
    });
    ctx.patch({ sessionId: info.id });
    if (task.app !== null) this.deps.grantApp?.(info.id, task.app);
    await pool.rename(info.id, runTitle(task, run.dueAt));
    const entry = pool.get(info.id);
    if (!entry) throw new Error("The session was closed before it started.");

    let last: RunOutcome | undefined;
    let finish!: (how: Ending) => void;
    const ending = new Promise<Ending>((resolve) => {
      finish = resolve;
    });
    const timer = setTimeout(() => finish("timeout"), spec.maxMinutes * 60_000);
    const onAbort = () => finish("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    this.waiting.set(info.id, (outcome) => {
      last = outcome;
      // 池在同一个同步段里还要收尾（复位忙闲、排队的消息出队），晚一拍再判是否做完
      setImmediate(() => {
        if (pool.isSettled(info.id)) finish("settled");
      });
    });
    try {
      entry.send(spec.prompt);
      const how = await ending;
      const result = await this.result(
        how,
        last,
        spec.maxMinutes,
        entry,
        info.id,
      );
      return { ...result, denials: this.deps.denials.take(info.id) };
    } finally {
      this.deps.denials.take(info.id);
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      this.waiting.delete(info.id);
    }
  }

  private async result(
    how: Ending,
    last: RunOutcome | undefined,
    maxMinutes: number,
    entry: { stop(): Promise<void> },
    sessionId: string,
  ): Promise<RunResult> {
    const text = (last?.text ?? "").slice(0, SUMMARY_MAX);
    if (how === "aborted")
      return {
        status: "interrupted",
        sessionId,
        summary: "The server stopped.",
      };
    if (how === "timeout") {
      await entry.stop().catch(() => {});
      return {
        status: "timeout",
        sessionId,
        summary: `Stopped after ${maxMinutes} minutes.${text ? ` ${text}` : ""}`,
      };
    }
    if (last?.error)
      return {
        status: "failed",
        sessionId,
        summary: last.error.slice(0, SUMMARY_MAX),
      };
    if (last?.aborted)
      return {
        status: "interrupted",
        sessionId,
        summary: "The run was stopped.",
      };
    return { status: "succeeded", sessionId, summary: text };
  }
}
