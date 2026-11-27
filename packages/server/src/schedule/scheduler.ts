// 调度器（docs/model/schedule.md §3）：只持有一个定时器，指向全部启用任务里最早的 next_at；
// 到点触发一次运行，按类型交给对应的运行器（schedule/run-*.ts），自己只管记录、重叠与并发、
// 错过、连续失败与一次性任务的收尾。
import { HttpError } from "../lib/http-error.js";
import type { RunPatch, TaskStore } from "../store/tasks.js";
import { countRuns, nextRun } from "./cron.js";
import type {
  Denial,
  PauseReason,
  RunStatus,
  RunTrigger,
  TaskKind,
  TaskRecord,
  TaskRun,
} from "./types.js";

/** 连续失败这么多次就自动暂停。 */
export const FAILURE_LIMIT = 3;
/** 同时运行的会话任务 / 脚本任务数；超出的这次记 skipped，不排队。 */
export const DEFAULT_LIMITS = { session: 3, script: 8 } as const;
// setTimeout 的上限约 24.8 天，更远的 next_at 分段等。
const MAX_TIMER_MS = 2 ** 31 - 1;
// 一次性任务撞上并发上限时过多久再试：它错过就永远丢了，不能像 cron 那样跳过。
const RETRY_ONCE_MS = 30_000;

export interface RunContext<T extends TaskRecord = TaskRecord> {
  task: T;
  run: TaskRun;
  /** 调度器停止时中止；运行器据此杀进程、停会话。 */
  signal: AbortSignal;
  /** 运行中更新记录（会话 id、日志路径等），界面不用等运行结束就能点进去。 */
  patch(p: RunPatch): void;
}

export interface RunResult {
  status: Extract<
    RunStatus,
    "succeeded" | "failed" | "timeout" | "interrupted"
  >;
  summary: string;
  exitCode?: number | null;
  sessionId?: string | null;
  logPath?: string | null;
  denials?: Denial[];
}

/** 运行器抛它：这次运行失败，并且任务要暂停（目标会话没了、工作区没了……）。 */
export class PauseTask extends Error {
  constructor(
    readonly reason: PauseReason,
    message: string,
  ) {
    super(message);
  }
}

/** 某一类任务的运行上下文，运行器据此直接拿到对应形状的 spec。 */
export type RunContextOf<K extends TaskKind> = RunContext<
  Extract<TaskRecord, { kind: K }>
>;

export type Runners = {
  [K in TaskKind]: (ctx: RunContextOf<K>) => Promise<RunResult>;
};

export interface SchedulerDeps {
  tasks: TaskStore;
  runners: Runners;
  limits?: Partial<Record<"session" | "script", number>>;
  /**
   * 一次运行记完之后（成功、失败、超时、跳过都算）：推送与清理挂在这里；它出错不影响调度。
   * task 是此刻的任务：连续失败等原因触发的自动暂停已经体现在它身上（enabled、pausedReason）。
   */
  onRun?: (task: TaskRecord, run: TaskRun) => void;
  warn?: (message: string, err: unknown) => void;
}

const isOnce = (t: TaskRecord): boolean => "at" in t.schedule;
const reason = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).slice(0, 500);

export class TaskScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private readonly flying = new Map<
    string,
    { task: TaskRecord; ac: AbortController; done: Promise<void> }
  >();

  constructor(private readonly deps: SchedulerDeps) {}

  private iso(ms = Date.now()): string {
    return new Date(ms).toISOString();
  }

  /** 启动：上次没跑完的记 interrupted，停机期间错过的记 missed（需要的补跑一次），然后开始计时。 */
  start(): void {
    this.stopped = false;
    const { tasks } = this.deps;
    tasks.interruptRunning(this.iso());
    const now = Date.now();
    for (const t of tasks.list())
      if (t.enabled && t.nextAt !== null && Date.parse(t.nextAt) <= now)
        this.recover(t, now);
    this.arm();
  }

  /** 停止：不再触发；进行中的运行被中止，它们的记录留给下次启动标成 interrupted。 */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const f of this.flying.values()) f.ac.abort();
  }

  /** 任务有增删改之后重排定时器。 */
  poke(): void {
    if (!this.stopped) this.arm();
  }

  /** 等进行中的运行都收尾（测试与优雅关闭用）。 */
  async whenIdle(): Promise<void> {
    while (this.flying.size > 0)
      await Promise.allSettled([...this.flying.values()].map((f) => f.done));
  }

  isRunning(taskId: string): boolean {
    return this.flying.has(taskId);
  }

  /** 立即运行一次：不动 next_at 与连续失败数；任务正在运行或并发满了就拒绝。 */
  async runNow(taskId: string): Promise<TaskRun> {
    const task = this.deps.tasks.get(taskId);
    if (!task) throw new HttpError("not_found", "Task not found.", 404);
    if (this.flying.has(taskId))
      throw new HttpError("task_running", "This task is already running.", 409);
    if (this.full(task.kind))
      throw new HttpError(
        "too_many_runs",
        "Too many tasks of this kind are running; try again later.",
        409,
      );
    return this.launch(task, "manual", this.iso());
  }

  private limitOf(kind: TaskKind): number | null {
    if (kind === "wake") return null;
    return this.deps.limits?.[kind] ?? DEFAULT_LIMITS[kind];
  }

  private full(kind: TaskKind): boolean {
    const limit = this.limitOf(kind);
    if (limit === null) return false;
    let n = 0;
    for (const f of this.flying.values()) if (f.task.kind === kind) n++;
    return n >= limit;
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const next = this.deps.tasks.earliestNextAt();
    if (next === null || this.stopped) return;
    const wait = Math.min(
      Math.max(0, Date.parse(next) - Date.now()),
      MAX_TIMER_MS,
    );
    this.timer = setTimeout(() => this.tick(), wait);
    this.timer.unref();
  }

  private tick(): void {
    this.timer = null;
    if (this.stopped) return;
    try {
      for (const t of this.deps.tasks.due(this.iso())) this.trigger(t);
    } catch (e) {
      this.deps.warn?.("调度器触发失败", e);
    }
    this.arm();
  }

  // 到点的任务：先推进 next_at，再决定是跑还是跳过。
  private trigger(task: TaskRecord): void {
    const dueAt = task.nextAt as string;
    const now = Date.now();
    const once = isOnce(task);
    const next = once ? null : nextRun(task.schedule, new Date(now));
    const busy = this.flying.has(task.id) || this.full(task.kind);
    if (busy && once) {
      // 一次性任务错过就丢了：不记跳过，稍后再试
      this.deps.tasks.patch(task.id, { nextAt: this.iso(now + RETRY_ONCE_MS) });
      return;
    }
    this.deps.tasks.patch(task.id, {
      nextAt: next ? next.toISOString() : null,
      lastRunAt: this.iso(now),
    });
    if (busy) {
      const run = this.deps.tasks.addRun({
        taskId: task.id,
        trigger: "schedule",
        dueAt,
        startedAt: this.iso(now),
        endedAt: this.iso(now),
        status: "skipped",
        sessionId: null,
        exitCode: null,
        logPath: null,
        summary: this.flying.has(task.id)
          ? "the previous run is still running"
          : "too many runs of this kind are running",
        denials: [],
      });
      this.report(task, run);
      return;
    }
    void this.launch(this.deps.tasks.get(task.id) ?? task, "schedule", dueAt);
  }

  // 启动时对一个已过期的任务：记一条 missed，需要补跑的补一次。
  private recover(task: TaskRecord, now: number): void {
    const { tasks } = this.deps;
    const dueAt = task.nextAt as string;
    const once = isOnce(task);
    const times = once
      ? 1
      : countRuns(
          task.schedule as { cron: string; timezone: string },
          new Date(Date.parse(dueAt) - 1),
          new Date(now),
        );
    tasks.addRun({
      taskId: task.id,
      trigger: "schedule",
      dueAt,
      startedAt: this.iso(now),
      endedAt: this.iso(now),
      status: "missed",
      sessionId: null,
      exitCode: null,
      logPath: null,
      summary: `missed ${times} scheduled run${times === 1 ? "" : "s"} while the server was down`,
      denials: [],
    });
    const next = once ? null : nextRun(task.schedule, new Date(now));
    tasks.patch(task.id, { nextAt: next ? next.toISOString() : null });
    if (task.catchUp === "once") {
      void this.launch(tasks.get(task.id) ?? task, "catch_up", dueAt);
    } else if (once) {
      this.pause(task.id, "completed");
    }
  }

  private launch(
    task: TaskRecord,
    trigger: RunTrigger,
    dueAt: string,
  ): Promise<TaskRun> {
    const { tasks } = this.deps;
    const run = tasks.addRun({
      taskId: task.id,
      trigger,
      dueAt,
      startedAt: this.iso(),
      endedAt: null,
      status: "running",
      sessionId: null,
      exitCode: null,
      logPath: null,
      summary: "",
      denials: [],
    });
    const ac = new AbortController();
    const done = this.execute(task, run, trigger, ac).finally(() =>
      this.flying.delete(task.id),
    );
    this.flying.set(task.id, { task, ac, done });
    return Promise.resolve(run);
  }

  private async execute(
    task: TaskRecord,
    run: TaskRun,
    trigger: RunTrigger,
    ac: AbortController,
  ): Promise<void> {
    const { tasks } = this.deps;
    let result: RunResult;
    let pause: PauseReason | null = null;
    try {
      // 按 kind 取到的运行器与 task 的分支是对应的，TS 看不出这层关联
      const runner = this.deps.runners[task.kind] as (
        ctx: RunContext,
      ) => Promise<RunResult>;
      result = await runner({
        task,
        run,
        signal: ac.signal,
        patch: (p) => {
          if (!this.stopped) tasks.patchRun(run.id, p);
        },
      });
    } catch (e) {
      if (e instanceof PauseTask) pause = e.reason;
      result = { status: "failed", summary: reason(e) };
    }
    // 停止后的结果不写库：记录留着 running，下次启动标成 interrupted
    if (this.stopped) return;
    const ended = tasks.patchRun(run.id, {
      endedAt: this.iso(),
      status: result.status,
      summary: result.summary,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.sessionId !== undefined
        ? { sessionId: result.sessionId }
        : {}),
      ...(result.logPath !== undefined ? { logPath: result.logPath } : {}),
      ...(result.denials ? { denials: result.denials } : {}),
    });
    // 运行期间任务被删了：记录随任务一起没了
    if (!ended) return;
    const fresh = tasks.get(task.id);
    if (fresh) {
      // 连续失败只数定时触发的 failed / timeout；手动运行与其余状态不动它
      let failures = fresh.failures;
      if (trigger !== "manual") {
        if (result.status === "succeeded") failures = 0;
        else if (result.status === "failed" || result.status === "timeout")
          failures++;
      }
      if (failures !== fresh.failures) tasks.patch(task.id, { failures });
      if (pause) this.pause(task.id, pause);
      else if (failures >= FAILURE_LIMIT) this.pause(task.id, "failures");
      else if (isOnce(task) && trigger !== "manual")
        this.pause(task.id, "completed");
    }
    this.report(tasks.get(task.id) ?? task, ended);
    this.arm();
  }

  private pause(id: string, why: PauseReason): void {
    this.deps.tasks.patch(id, {
      enabled: false,
      pausedReason: why,
      nextAt: null,
    });
  }

  private report(task: TaskRecord, run: TaskRun): void {
    this.safely(() => this.deps.onRun?.(task, run));
  }

  private safely(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.deps.warn?.("调度器回调失败", e);
    }
  }
}
