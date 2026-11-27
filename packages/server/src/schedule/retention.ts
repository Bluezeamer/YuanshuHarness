// 保留与清理（schedule.md §9）：每个任务留最近 30 个未转正的运行会话与 500 条运行记录，
// 删任务连带运行记录、脚本日志与未转正的运行会话，已完成的一次性任务 30 天后自动删除。
import { rm } from "node:fs/promises";
import type { TaskStore } from "../store/tasks.js";
import type { TaskRecord, TaskRun } from "./types.js";

export const KEEP_SESSIONS = 30;
export const KEEP_RUNS = 500;
export const COMPLETED_KEEP_MS = 30 * 24 * 3600 * 1000;
const SWEEP_MS = 3600 * 1000;

export interface RetentionDeps {
  tasks: TaskStore;
  /** 删会话（pool.remove）；"running" 的留到下一轮。 */
  removeSession(id: string): Promise<"ok" | "not_found" | "running">;
  /** 会话还挂着哪个任务（没转正才有）：转正的与 wake 类指向的普通会话都不删。 */
  taskIdOf(sessionId: string): string | null;
  warn?: (message: string, err?: unknown) => void;
}

export class Retention {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 清理一件接一件做，不与自己并发。 */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: RetentionDeps) {}

  start(): void {
    if (this.timer) return;
    this.enqueue(() => this.sweep());
    this.timer = setInterval(() => this.enqueue(() => this.sweep()), SWEEP_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一次运行结束后修剪这个任务。 */
  afterRun(taskId: string): void {
    this.enqueue(() => this.trim(taskId));
  }

  /** 删任务，连带运行记录、脚本日志与未转正的运行会话。 */
  async removeTask(taskId: string): Promise<boolean> {
    await this.drop(this.deps.tasks.pruneRuns(taskId, 0), taskId);
    return this.deps.tasks.remove(taskId);
  }

  /** 排队的清理都做完了（与调度器的 whenIdle 同名同义）。 */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  private enqueue(job: () => Promise<void>): void {
    this.queue = this.queue
      .then(job)
      .catch((err) => this.deps.warn?.("保留与清理失败", err));
  }

  private async sweep(): Promise<void> {
    const cutoff = Date.now() - COMPLETED_KEEP_MS;
    for (const task of this.deps.tasks.list()) {
      if (expired(task, cutoff)) await this.removeTask(task.id);
      else await this.trim(task.id);
    }
  }

  private async trim(taskId: string): Promise<void> {
    const { tasks } = this.deps;
    // 先按会话数收：最新的 KEEP_SESSIONS 个未转正的留下，更早的连会话一起删（记录还在）
    let kept = 0;
    for (const run of tasks.listRuns(taskId, KEEP_RUNS)) {
      if (!run.sessionId || this.deps.taskIdOf(run.sessionId) !== taskId)
        continue;
      if (++kept <= KEEP_SESSIONS) continue;
      await this.dropSession(run);
    }
    await this.drop(tasks.pruneRuns(taskId, KEEP_RUNS), taskId);
  }

  /** 这些运行记录已经从库里删了：清掉它们的日志与未转正的会话。 */
  private async drop(runs: TaskRun[], taskId: string): Promise<void> {
    for (const run of runs) {
      if (run.logPath) await rm(run.logPath, { force: true });
      if (run.sessionId && this.deps.taskIdOf(run.sessionId) === taskId)
        await this.deps.removeSession(run.sessionId);
    }
  }

  private async dropSession(run: TaskRun): Promise<void> {
    if ((await this.deps.removeSession(run.sessionId as string)) === "running")
      return;
    this.deps.tasks.patchRun(run.id, { sessionId: null });
  }
}

const expired = (task: TaskRecord, cutoff: number): boolean =>
  task.pausedReason === "completed" &&
  Date.parse(task.lastRunAt ?? task.updatedAt) < cutoff;
