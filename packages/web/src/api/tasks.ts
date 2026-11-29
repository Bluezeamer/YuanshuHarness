import type { Tier } from "./defaults";
import { enc, request } from "./http";
import type { ConfigModel } from "./sessionConfig";

// 定时任务（docs/model/schedule.md）：与服务端 schedule/types.ts、api/tasks.ts 的视图一一对应。

export type TaskKind = "script" | "session" | "wake";
export type NotifyMode = "failure" | "done" | "none";
export type CatchUp = "none" | "once";
export type PauseReason =
  | "user"
  | "failures"
  | "target-gone"
  | "workspace-gone"
  | "app-removed"
  | "completed";

/** cron 带 IANA 时区，或一次性的 UTC 时间点（ISO）。 */
export type TaskSchedule = { cron: string; timezone: string } | { at: string };
/** 写入时的触发：cron（时区缺省取 Server 所在时区）、一次性时间点、相对时长，三选一。 */
export type ScheduleInput =
  | { cron: string; timezone?: string }
  | { at: string }
  | { after: string };

export type TaskOrigin = { by: "user" } | { by: "agent"; sessionId: string };

export interface TaskEnvEntry {
  key: string;
  value?: string;
  secretId?: string;
  prefix?: string;
}

/** 脚本成功后把输出放进哪个会话：notice 只记在对话里，wake 同时唤醒模型（schedule.md §4）。 */
export type DeliverMode = "notice" | "wake";
export interface ScriptDeliver {
  sessionId: string;
  mode: DeliverMode;
}

export interface ScriptSpec {
  /** 环境 id；本机是 `local`。 */
  host: string;
  command: string;
  args: string[];
  env: TaskEnvEntry[];
  cwd: string | null;
  timeoutSec: number;
  deliver: ScriptDeliver | null;
}

export interface SessionSpec {
  prompt: string;
  /** 创建那一刻的会话配置快照。 */
  config: {
    model: ConfigModel;
    capabilities: string[] | null;
    permissionTier: Tier;
  };
  promptPresetId: string | null;
  modePresetIds: string[];
  maxMinutes: number;
}

export interface WakeSpec {
  targetSessionId: string;
  prompt: string;
}

export type RunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "timeout"
  | "skipped"
  | "missed"
  | "interrupted";
export type RunTrigger = "schedule" | "manual" | "catch_up";

/** 被拒绝的动作；appeal 是模型申诉的结果。 */
export interface Denial {
  tool: string;
  summary: string;
  reason: string;
  appeal: "none" | "allowed" | "denied";
}

export interface TaskRun {
  id: string;
  taskId: string;
  trigger: RunTrigger;
  dueAt: string;
  startedAt: string;
  endedAt: string | null;
  status: RunStatus;
  sessionId: string | null;
  exitCode: number | null;
  logPath: string | null;
  summary: string;
  denials: Denial[];
}

interface TaskBase {
  id: string;
  name: string;
  description: string;
  schedule: TaskSchedule;
  enabled: boolean;
  pausedReason: PauseReason | null;
  app: string | null;
  notify: NotifyMode;
  catchUp: CatchUp;
  nextAt: string | null;
  lastRunAt: string | null;
  /** 连续失败次数。 */
  failures: number;
  origin: TaskOrigin;
  workspaceId: string | null;
  createdAt: string;
  updatedAt: string;
  /** 触发的人话（「每天 08:00」）。 */
  scheduleText: string;
  /** 之后的 3 次触发（ISO）；暂停的没有。 */
  upcoming: string[];
  running: boolean;
  lastRun: {
    id: string;
    status: RunStatus;
    trigger: RunTrigger;
    startedAt: string;
    endedAt: string | null;
    denials: number;
  } | null;
}

export type TaskView = TaskBase &
  (
    | { kind: "script"; spec: ScriptSpec }
    | { kind: "session"; spec: SessionSpec }
    | { kind: "wake"; spec: WakeSpec }
  );

/** 创建：spec 的缺省项（args、env、超时、会话配置等）由服务端补。 */
export type NewTask = {
  name: string;
  description?: string;
  schedule: ScheduleInput;
  notify?: NotifyMode;
  catchUp?: CatchUp;
  workspaceId?: string | null;
  /** 挂在哪个应用上（脚本与会话任务）。 */
  app?: string;
} & (
  | {
      kind: "script";
      spec: Partial<ScriptSpec> & Pick<ScriptSpec, "host" | "command">;
    }
  | {
      kind: "session";
      spec: Partial<SessionSpec> & Pick<SessionSpec, "prompt">;
    }
);

/** 改任务：给了的字段才改；spec 整个替换；enabled 为 false 是暂停，为 true 是继续。 */
export interface TaskPatch {
  name?: string;
  description?: string;
  schedule?: ScheduleInput;
  notify?: NotifyMode;
  catchUp?: CatchUp;
  workspaceId?: string | null;
  /** 换挂靠的应用；null 取消挂靠。 */
  app?: string | null;
  enabled?: boolean;
  spec?: ScriptSpec | SessionSpec | WakeSpec;
}

const TASKS = "/api/v1/tasks";

export const fetchTasks = async (token: string | null) =>
  (await request<{ tasks: TaskView[] }>("GET", TASKS, token)).tasks;

export const createTask = (token: string | null, input: NewTask) =>
  request<TaskView>("POST", TASKS, token, input);

export const patchTask = (token: string | null, id: string, patch: TaskPatch) =>
  request<TaskView>("PATCH", `${TASKS}/${enc(id)}`, token, patch);

export const deleteTask = (token: string | null, id: string) =>
  request("DELETE", `${TASKS}/${enc(id)}`, token);

/** 立即运行一次：返回刚开始的那条运行记录，运行本身在后台。 */
export const runTask = (token: string | null, id: string) =>
  request<TaskRun>("POST", `${TASKS}/${enc(id)}/run`, token);

export const fetchRuns = async (token: string | null, id: string, limit = 50) =>
  (
    await request<{ runs: TaskRun[] }>(
      "GET",
      `${TASKS}/${enc(id)}/runs?limit=${limit}`,
      token,
    )
  ).runs;

/** 脚本运行的日志（只留尾部）。 */
export const fetchRunLog = async (
  token: string | null,
  id: string,
  runId: string,
) =>
  (
    await request<{ text: string }>(
      "GET",
      `${TASKS}/${enc(id)}/runs/${enc(runId)}/log`,
      token,
    )
  ).text;
