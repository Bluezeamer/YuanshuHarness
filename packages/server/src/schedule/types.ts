// 定时任务的数据形状（docs/model/schedule.md §2）：表 tasks / task_runs 的领域类型，存储与调度共用。
import type { Denial } from "../permission/scheduled.js";
import type { ConfigBody } from "../store/session-configs.js";

export type { Denial };

export const TASK_KINDS = ["script", "session", "wake"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** cron 带 IANA 时区，或一次性的 UTC 时间点（ISO 字符串）。 */
export type TaskSchedule = { cron: string; timezone: string } | { at: string };

export const NOTIFY_MODES = ["failure", "done", "none"] as const;
export type NotifyMode = (typeof NOTIFY_MODES)[number];

export const CATCH_UP_MODES = ["none", "once"] as const;
export type CatchUp = (typeof CATCH_UP_MODES)[number];

export const DELIVER_MODES = ["notice", "wake"] as const;
export type DeliverMode = (typeof DELIVER_MODES)[number];

export const PAUSE_REASONS = [
  "user",
  "failures",
  "target-gone",
  "workspace-gone",
  "app-removed",
  "completed",
] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export type TaskOrigin = { by: "user" } | { by: "agent"; sessionId: string };

/** env 的一项与 MCP 条目同形：明文值或密码库引用（store/mcp.ts 的 McpEntry）。 */
export interface TaskEnvEntry {
  key: string;
  value?: string;
  secretId?: string;
  prefix?: string;
}

/** 脚本输出的交付目标：成功且有输出时把输出作为一条自定义消息放进这个会话。 */
export interface ScriptDeliver {
  sessionId: string;
  mode: DeliverMode;
}

export interface ScriptSpec {
  /** 环境 id；`server` 是 Server 本机的对外别名，存的时候就用 `local`。 */
  host: string;
  command: string;
  args: string[];
  env: TaskEnvEntry[];
  cwd: string | null;
  timeoutSec: number;
  /** 没有交付（旧数据里没有这个字段）就是 null。 */
  deliver: ScriptDeliver | null;
}

export interface SessionSpec {
  prompt: string;
  /** 创建那一刻的会话配置快照（模型、能力、权限档位），档位缺省 auto。 */
  config: ConfigBody;
  promptPresetId: string | null;
  modePresetIds: string[];
  maxMinutes: number;
}

export interface WakeSpec {
  targetSessionId: string;
  prompt: string;
}

export interface TaskBase {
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
  /** 连续失败次数（只数定时触发的 failed / timeout）。 */
  failures: number;
  origin: TaskOrigin;
  workspaceId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TaskRecord = TaskBase &
  (
    | { kind: "script"; spec: ScriptSpec }
    | { kind: "session"; spec: SessionSpec }
    | { kind: "wake"; spec: WakeSpec }
  );

export const RUN_TRIGGERS = ["schedule", "manual", "catch_up"] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

export const RUN_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "timeout",
  "skipped",
  "missed",
  "interrupted",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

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

/** 唤醒消息的卡片数据：实时事件与历史接口共用（schedule.md §4）。 */
export interface ScheduleNotice {
  taskId: string;
  taskName: string;
  dueAt: string;
  prompt: string;
  /** 脚本输出的交付；唤醒消息没有这个字段。 */
  delivery?: {
    output: string;
    truncated: boolean;
    logPath: string | null;
    wake: boolean;
  };
}
