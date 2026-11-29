// 任务的创建、修改、删除与立即运行（REST 与之后的 agent 工具共用）：时间的语义、引用是否存在、
// 暂停与继续的状态变化都在这里，调度器与清理只通过构造参数接进来。
import { readFileSync } from "node:fs";
import { HttpError } from "../lib/http-error.js";
import { LOCAL_ENV_ID } from "../store/environments.js";
import type { TaskPatch, TaskStore } from "../store/tasks.js";
import {
  cronProblem,
  MIN_INTERVAL_MS,
  minIntervalProblem,
  nextRun,
  parseAfter,
  parseAt,
  serverTimezone,
} from "./cron.js";
import { describeSchedule, upcoming } from "./describe.js";
import type { NewTaskInput, ScheduleInput, TaskPatchInput } from "./input.js";
import type { Retention } from "./retention.js";
import type { TaskScheduler } from "./scheduler.js";
import type {
  ScriptSpec,
  SessionSpec,
  TaskKind,
  TaskOrigin,
  TaskRecord,
  TaskRun,
  TaskSchedule,
  WakeSpec,
} from "./types.js";

/** 界面用的任务：记录加上触发的人话、未来 3 次触发、是否在跑、最近一次运行的摘要（列表的状态点与左轨小点用）。 */
export type TaskView = TaskRecord & {
  scheduleText: string;
  upcoming: string[];
  running: boolean;
  lastRun: {
    id: string;
    status: TaskRun["status"];
    trigger: TaskRun["trigger"];
    startedAt: string;
    endedAt: string | null;
    denials: number;
  } | null;
};

export interface TaskServiceDeps {
  tasks: TaskStore;
  scheduler: Pick<TaskScheduler, "poke" | "runNow" | "isRunning">;
  retention: Pick<Retention, "removeTask">;
  /** 环境 id 存在（本机是 `local`）。 */
  hostExists(id: string): boolean;
  workspaceExists(id: string): boolean;
  /** 会话存在且没有归档：唤醒与交付的目标。 */
  sessionAlive(id: string): boolean;
  /** 会话所在的工作区；没有这个会话或没绑工作区返回 null。 */
  workspaceOfSession(id: string): string | null;
  /** 应用已登记：任务挂靠的目标。 */
  appExists(name: string): boolean;
}

/** 触发太密（低于最短间隔）：错误码单列，工具据此补上「改用后台任务等回调」的指引。 */
export const TOO_FREQUENT = "too_frequent";

const bad = (message: string, code = "bad_request"): never => {
  throw new HttpError(code, message, 400);
};

export class TaskService {
  constructor(private readonly deps: TaskServiceDeps) {}

  list(): TaskRecord[] {
    return this.deps.tasks.list();
  }

  get(id: string): TaskRecord {
    return this.deps.tasks.get(id) ?? this.missing();
  }

  view(task: TaskRecord, now = new Date()): TaskView {
    const [last] = this.deps.tasks.listRuns(task.id, 1);
    return {
      ...task,
      scheduleText: describeSchedule(task.schedule),
      upcoming: task.enabled ? upcoming(task.schedule, now) : [],
      running: this.running(task.id),
      lastRun: last
        ? {
            id: last.id,
            status: last.status,
            trigger: last.trigger,
            startedAt: last.startedAt,
            endedAt: last.endedAt,
            denials: last.denials.length,
          }
        : null,
    };
  }

  views(): TaskView[] {
    return this.list().map((t) => this.view(t));
  }

  /** 按名称找（不分大小写）；没有就 404，信息直接给 agent 看。 */
  byName(name: string): TaskRecord {
    return (
      this.deps.tasks.getByName(name) ??
      this.fail("not_found", `No task named "${name}".`, 404)
    );
  }

  running(id: string): boolean {
    return this.deps.scheduler.isRunning(id);
  }

  runs(id: string, limit?: number): TaskRun[] {
    this.get(id);
    return this.deps.tasks.listRuns(id, limit);
  }

  /** 创建前的全部校验（时间、引用、重名），不写库；返回换算后的触发。批准卡片先问这一步再问人。 */
  check(input: NewTaskInput): TaskSchedule {
    const schedule = this.resolveSchedule(
      input.schedule,
      input.kind,
      new Date(),
    );
    this.checkSpec(input.spec);
    this.checkApp(input.kind, input.app ?? null, input.spec);
    if (input.kind === "session" && input.workspaceId)
      this.checkWorkspace(input.workspaceId);
    this.checkName(input.name);
    return schedule;
  }

  create(input: NewTaskInput, origin: TaskOrigin): TaskRecord {
    const schedule = this.check(input);
    // 交付型的脚本任务：推送缺省告诉我一声，工作区缺省取目标会话的（IM 按工作区找聊天）
    const deliver = input.kind === "script" ? input.spec.deliver : null;
    const task = this.deps.tasks.create({
      name: input.name,
      description: input.description,
      schedule,
      enabled: true,
      pausedReason: null,
      app: input.app ?? null,
      notify: input.notify ?? (deliver ? "done" : "failure"),
      // 错过的一次性任务就永远丢了，缺省补跑；cron 下一次还会来
      catchUp: input.catchUp ?? ("at" in schedule ? "once" : "none"),
      nextAt: this.nextAt(schedule, new Date()),
      origin,
      workspaceId:
        input.kind === "session"
          ? (input.workspaceId ?? null)
          : deliver
            ? input.workspaceId === undefined
              ? this.deps.workspaceOfSession(deliver.sessionId)
              : input.workspaceId
            : null,
      kind: input.kind,
      spec: input.spec,
    } as Parameters<TaskStore["create"]>[0]);
    this.deps.scheduler.poke();
    return task;
  }

  update(id: string, patch: TaskPatchInput): TaskRecord {
    const updated = this.deps.tasks.patch(id, this.plan(this.get(id), patch));
    this.deps.scheduler.poke();
    return updated ?? this.missing();
  }

  /** 改任务前的全部校验与换算：返回将要写库的字段，不写。批准卡片据此写前后对比。 */
  plan(task: TaskRecord, patch: TaskPatchInput, now = new Date()): TaskPatch {
    const p: TaskPatch = {};
    if (
      patch.name !== undefined &&
      patch.name.toLowerCase() !== task.name.toLowerCase()
    )
      this.checkName(patch.name);
    if (patch.name !== undefined) p.name = patch.name;
    if (patch.description !== undefined) p.description = patch.description;
    if (patch.notify !== undefined) p.notify = patch.notify;
    if (patch.catchUp !== undefined) p.catchUp = patch.catchUp;
    if (patch.workspaceId !== undefined && task.kind === "session") {
      if (patch.workspaceId !== null) this.checkWorkspace(patch.workspaceId);
      p.workspaceId = patch.workspaceId;
    }
    if (patch.spec !== undefined) {
      this.checkSpec(patch.spec);
      p.spec = patch.spec;
    }
    if (patch.app !== undefined || patch.spec !== undefined) {
      const app = patch.app !== undefined ? patch.app : task.app;
      this.checkApp(task.kind, app, patch.spec ?? task.spec);
      if (patch.app !== undefined) p.app = patch.app;
    }
    if (patch.schedule !== undefined)
      p.schedule = this.resolveSchedule(patch.schedule, task.kind, now);
    const resuming = patch.enabled === true && !task.enabled;
    if (patch.enabled === false && task.enabled) {
      p.enabled = false;
      p.pausedReason = "user";
      p.nextAt = null;
    } else if (resuming) {
      p.enabled = true;
      p.pausedReason = null;
      p.failures = 0;
    }
    // 继续，或在运行中的任务上改了时间：从现在起重算下一次，不补跑
    if (resuming || (p.schedule && task.enabled && patch.enabled !== false))
      p.nextAt = this.nextAt(p.schedule ?? task.schedule, now);
    return p;
  }

  async remove(id: string): Promise<void> {
    this.get(id);
    if (this.deps.scheduler.isRunning(id))
      throw new HttpError(
        "task_running",
        "This task is running; try again when it has finished.",
        409,
      );
    await this.deps.retention.removeTask(id);
    this.deps.scheduler.poke();
  }

  /** 挂在这个应用上的任务。 */
  forApp(name: string): TaskRecord[] {
    return this.deps.tasks.forApp(name);
  }

  /** 应用要删了：挂着的任务要么一并删（运行中的会拒绝），要么取消挂靠并暂停（`app-removed`）。 */
  async releaseApp(name: string, mode: "delete" | "detach"): Promise<void> {
    for (const t of this.deps.tasks.forApp(name)) {
      if (mode === "delete") await this.remove(t.id);
      else
        this.deps.tasks.patch(t.id, {
          app: null,
          enabled: false,
          pausedReason: "app-removed",
          nextAt: null,
        });
    }
    this.deps.scheduler.poke();
  }

  /** 脚本运行的日志尾部；文件还没有（刚开始）或已被清理就是空串。 */
  runLog(id: string, runId: string): string {
    this.get(id);
    const run = this.deps.tasks.getRun(runId);
    if (!run || run.taskId !== id) this.missing();
    if (!run.logPath) return "";
    try {
      return readFileSync(run.logPath, "utf8");
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return "";
      throw err;
    }
  }

  runNow(id: string): Promise<TaskRun> {
    return this.deps.scheduler.runNow(id);
  }

  private fail(code: string, message: string, status: number): never {
    throw new HttpError(code, message, status);
  }

  private checkName(name: string): void {
    if (this.deps.tasks.getByName(name))
      this.fail("name_exists", `A task named ${name} already exists.`, 409);
  }

  private missing(): never {
    throw new HttpError("not_found", "Task not found.", 404);
  }

  private nextAt(schedule: TaskSchedule, now: Date): string {
    const next = nextRun(schedule, now);
    if (!next)
      return bad(
        "the one-off time has already passed: set a new time with at or after",
      );
    return next.toISOString();
  }

  // 三种写法换成存下来的形式：cron 带时区，after 在这一刻换成固定的 at
  private resolveSchedule(
    input: ScheduleInput,
    kind: TaskKind,
    now: Date,
  ): TaskSchedule {
    // 唤起模型的任务有最短间隔（schedule.md §3）：低于它该由 agent 自己后台等待
    const minMs = kind === "script" ? 0 : MIN_INTERVAL_MS;
    if ("cron" in input) {
      const schedule = {
        cron: input.cron,
        timezone: input.timezone ?? serverTimezone(),
      };
      const problem = cronProblem(schedule.cron, schedule.timezone);
      if (problem) return bad(problem);
      const often = minMs > 0 ? minIntervalProblem(schedule, now, minMs) : null;
      if (often) return bad(often, TOO_FREQUENT);
      return schedule;
    }
    try {
      const at =
        "at" in input
          ? parseAt(input.at)
          : new Date(now.getTime() + parseAfter(input.after));
      if (at.getTime() - now.getTime() < minMs)
        return bad(
          `a one-off ${kind} task must be at least ${MIN_INTERVAL_MS / 60_000} minutes from now`,
          TOO_FREQUENT,
        );
      return { at: at.toISOString() };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      return bad(err instanceof Error ? err.message : String(err));
    }
  }

  // spec 里引用的东西得存在；唤醒的目标与交付的目标死了，任务会在第一次触发时暂停，不如创建时就说
  private checkSpec(spec: ScriptSpec | SessionSpec | WakeSpec): void {
    if ("targetSessionId" in spec) {
      if (!this.deps.sessionAlive(spec.targetSessionId))
        bad("The target session does not exist or is archived.");
    } else if ("host" in spec) {
      if (!this.deps.hostExists(spec.host))
        bad(`Host ${spec.host} does not exist.`);
      if (spec.deliver && !this.deps.sessionAlive(spec.deliver.sessionId))
        bad("The delivery target session does not exist or is archived.");
    }
  }

  // 挂靠：应用要存在；唤醒任务是叫醒会话的，不挂应用；脚本只能跑在 server 上（缺省目录是应用目录）
  private checkApp(
    kind: TaskKind,
    app: string | null,
    spec: ScriptSpec | SessionSpec | WakeSpec,
  ): void {
    if (app === null) return;
    if (kind === "wake")
      bad("A wake task cannot belong to an app: it wakes a session.");
    if (!this.deps.appExists(app)) bad(`The app "${app}" does not exist.`);
    if (kind === "script" && (spec as ScriptSpec).host !== LOCAL_ENV_ID)
      bad('A script task that belongs to an app runs on the host "server".');
  }

  private checkWorkspace(id: string): void {
    if (!this.deps.workspaceExists(id)) bad("The workspace does not exist.");
  }
}
