import type { Tier } from "../../../api/defaults";
import type { LibrarySession } from "../../../api/sessionLibrary";
import type {
  CatchUp,
  DeliverMode,
  NewTask,
  NotifyMode,
  PauseReason,
  RunStatus,
  RunTrigger,
  ScheduleInput,
  TaskKind,
  TaskPatch,
  TaskRun,
  TaskView,
} from "../../../api/tasks";
import { fmtDateTime, relTime, toLocalInput } from "../../../ui";

export const NAME_MAX = 64;
export const DESC_MAX = 2000;
export const TIMEOUT_MAX = 6 * 3600;
export const MAX_MINUTES_MAX = 24 * 60;

export const KIND_LABEL: Record<TaskKind, string> = {
  script: "脚本",
  session: "会话",
  wake: "唤醒",
};

export const KIND_HINT: Record<TaskKind, string> = {
  script: "到点在主机上跑一条命令，不用模型。",
  session: "到点新开一个无人值守的会话，按提示词做事。",
  wake: "到点叫醒一个已有会话，多由 agent 自己设。",
};

export const TRIGGER_LABEL: Record<RunTrigger, string> = {
  schedule: "定时",
  manual: "手动",
  catch_up: "补跑",
};

export const NOTIFY_LABEL: Record<NotifyMode, string> = {
  failure: "仅失败",
  done: "每次完成",
  none: "不推送",
};

export const NOTIFY_HINT: Record<NotifyMode, string> = {
  failure: "运行失败、超时或有被拒动作时推送。",
  done: "每次运行结束都推送。",
  none: "不推送，只在这里看记录。",
};

export const CATCH_UP_LABEL: Record<CatchUp, string> = {
  none: "不补跑",
  once: "补跑一次",
};

export const CATCH_UP_HINT: Record<CatchUp, string> = {
  none: "Server 停机期间错过的触发就算了，等下一次。",
  once: "Server 停机期间错过了，启动后补跑一次。",
};

export const DELIVER_LABEL: Record<DeliverMode, string> = {
  notice: "只记录",
  wake: "并唤醒模型",
};

export const DELIVER_HINT: Record<DeliverMode, string> = {
  notice:
    "输出作为一条通知放进会话，不调用模型；之后在那个会话里聊天，模型看得到。",
  wake: "输出放进会话后立刻唤醒模型回应，每次运行会多花一轮模型额度。",
};

/** 交付目标的下拉项：最近更新的在前，标题后面带编号与更新时间（会话常常同名）。 */
export function deliverTargets(
  sessions: readonly Pick<
    LibrarySession,
    "id" | "title" | "no" | "updatedAt"
  >[],
  max = 100,
): { id: string; name: string }[] {
  return [...sessions]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, max)
    .map((s) => ({
      id: s.id,
      name: `${s.title}${s.no ? ` ${s.no}` : ""} · ${fmtDateTime(s.updatedAt)}`,
    }));
}

export const TIER_LABEL: Record<Tier, string> = {
  rules: "按规则",
  auto: "模型审批",
  full: "全部通过",
};

export const TIER_HINT: Record<Tier, string> = {
  rules: "只放行规则允许的动作，其余一律拒绝。",
  auto: "规则之外的动作交审批模型判断，拒绝的会记在运行记录里。",
  full: "不设限：无人值守时请只给你信得过的提示词。",
};

const PAUSE_TEXT: Record<PauseReason, string> = {
  user: "已暂停",
  failures: "连续失败，已暂停",
  "target-gone": "目标会话不在了，已暂停",
  "workspace-gone": "工作区不在了，已暂停",
  "app-removed": "所属应用已删除，已暂停",
  completed: "已完成",
};

export const RUN_LABEL: Record<RunStatus, string> = {
  running: "运行中",
  succeeded: "成功",
  failed: "失败",
  timeout: "超时",
  skipped: "已跳过",
  missed: "已错过",
  interrupted: "被中断",
};

export type Tone = "live" | "warn" | "danger" | "idle" | "accent";

export const RUN_TONE: Record<RunStatus, Tone> = {
  running: "live",
  succeeded: "live",
  failed: "danger",
  timeout: "danger",
  skipped: "idle",
  missed: "warn",
  interrupted: "warn",
};

// ---- 状态与分组 ----

export interface TaskStatus {
  text: string;
  tone: Tone;
  motion?: "pulse";
}

const failedRun = (t: TaskView) =>
  t.lastRun?.status === "failed" || t.lastRun?.status === "timeout";

/** 左列表与详情头共用的一枚状态：运行中 > 暂停 > 上次失败 > 有被拒动作 > 正常。 */
export function statusOf(t: TaskView): TaskStatus {
  if (t.running) return { text: "运行中", tone: "live", motion: "pulse" };
  if (!t.enabled && t.pausedReason) {
    const fault = t.pausedReason !== "user" && t.pausedReason !== "completed";
    return {
      text: PAUSE_TEXT[t.pausedReason],
      tone: t.pausedReason === "failures" ? "danger" : fault ? "warn" : "idle",
    };
  }
  if (!t.enabled) return { text: "已暂停", tone: "idle" };
  if (failedRun(t)) return { text: "上次失败", tone: "danger" };
  if ((t.lastRun?.denials ?? 0) > 0)
    return { text: "有被拒动作", tone: "warn" };
  return t.lastRun
    ? { text: "正常", tone: "live" }
    : { text: "还没运行过", tone: "idle" };
}

export type GroupKey = "running" | "failed" | "ok" | "paused";

const GROUPS: ReadonlyArray<{ key: GroupKey; name: string }> = [
  { key: "failed", name: "失败" },
  { key: "running", name: "运行中" },
  { key: "ok", name: "正常" },
  { key: "paused", name: "已暂停" },
];

const groupOf = (t: TaskView): GroupKey =>
  !t.enabled
    ? "paused"
    : t.running
      ? "running"
      : failedRun(t)
        ? "failed"
        : "ok";

export interface TaskSection {
  key: GroupKey;
  name: string;
  items: TaskView[];
}

/** 按状态分组（空组不出现），名称、描述与触发文字里含关键字才留下。 */
export function sectionsOf(
  tasks: readonly TaskView[],
  query: string,
): TaskSection[] {
  const q = query.trim().toLowerCase();
  const shown = q
    ? tasks.filter((t) =>
        [t.name, t.description, t.scheduleText].some((s) =>
          s.toLowerCase().includes(q),
        ),
      )
    : tasks;
  return GROUPS.map((g) => ({
    ...g,
    items: shown.filter((t) => groupOf(t) === g.key),
  })).filter((g) => g.items.length > 0);
}

// ---- 列表行的悬停详情 ----

/** 「2026-11-22 08:00」：周期任务按它自己的时区写（与「每天 08:00（时区）」对得上），一次性任务按浏览器所在时区。 */
export function whenText(t: Pick<TaskView, "schedule">, iso: string): string {
  if (!("cron" in t.schedule)) return fmtDateTime(iso);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: t.schedule.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

export function peekFacts(t: TaskView, now: number): [string, string][] {
  const facts: [string, string][] = [["类型", KIND_LABEL[t.kind]]];
  if (t.enabled && t.nextAt) facts.push(["下次运行", whenText(t, t.nextAt)]);
  if (t.lastRun)
    facts.push([
      "上次运行",
      `${relTime(t.lastRun.startedAt, now)} · ${RUN_LABEL[t.lastRun.status]}`,
    ]);
  return facts;
}

// ---- 运行记录 ----

/** 「5 秒」「2 分 3 秒」；还没结束返回空串。 */
export function durationText(run: Pick<TaskRun, "startedAt" | "endedAt">) {
  if (!run.endedAt) return "";
  const s = Math.max(
    0,
    Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000),
  );
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

// ---- 草稿 ----

/** 设置页的草稿：各类型的字段摊平放在一起，没用到的字段不参与保存。数字存字符串，保存时才校验。 */
export interface Editable {
  name: string;
  description: string;
  when: "cron" | "at";
  cron: string;
  timezone: string;
  /** `datetime-local` 的值（本地时间，到分钟）。 */
  at: string;
  notify: NotifyMode;
  catchUp: CatchUp;
  /** script */
  host: string;
  command: string;
  /** 每行一个参数。 */
  args: string;
  cwd: string;
  timeout: string;
  /** 脚本成功后把输出放进哪个会话；空串是不交付。 */
  deliverTo: string;
  deliverMode: DeliverMode;
  /** session 与 wake 共用。 */
  prompt: string;
  /** session：运行出来的会话归哪个工作区。 */
  workspaceId: string;
  /** 所属应用的名字；空串是不属于任何应用（唤醒任务没有这一项）。 */
  app: string;
  tier: Tier;
  maxMinutes: string;
}

/** 新建时的缺省值：每天早上 8 点、仅失败时推送。 */
export function blankEditable(host: string, workspaceId: string): Editable {
  return {
    name: "",
    description: "",
    when: "cron",
    cron: "0 8 * * *",
    timezone: "",
    at: "",
    notify: "failure",
    catchUp: "none",
    host,
    command: "",
    args: "",
    cwd: "",
    timeout: "600",
    deliverTo: "",
    deliverMode: "notice",
    prompt: "",
    workspaceId,
    app: "",
    tier: "auto",
    maxMinutes: "30",
  };
}

export function editableOf(t: TaskView): Editable {
  const base: Editable = {
    ...blankEditable("local", t.workspaceId ?? ""),
    name: t.name,
    description: t.description,
    when: "cron" in t.schedule ? "cron" : "at",
    cron: "cron" in t.schedule ? t.schedule.cron : "",
    timezone: "cron" in t.schedule ? t.schedule.timezone : "",
    at: "at" in t.schedule ? toLocalInput(t.schedule.at) : "",
    notify: t.notify,
    catchUp: t.catchUp,
    app: t.app ?? "",
  };
  if (t.kind === "script")
    return {
      ...base,
      host: t.spec.host,
      command: t.spec.command,
      args: t.spec.args.join("\n"),
      cwd: t.spec.cwd ?? "",
      timeout: String(t.spec.timeoutSec),
      deliverTo: t.spec.deliver?.sessionId ?? "",
      deliverMode: t.spec.deliver?.mode ?? "notice",
    };
  if (t.kind === "session")
    return {
      ...base,
      prompt: t.spec.prompt,
      tier: t.spec.config.permissionTier,
      maxMinutes: String(t.spec.maxMinutes),
    };
  return { ...base, prompt: t.spec.prompt };
}

const int = (s: string, min: number, max: number): number | null => {
  const n = Number(s);
  return s.trim() !== "" && Number.isInteger(n) && n >= min && n <= max
    ? n
    : null;
};

const argList = (s: string) =>
  s
    .split("\n")
    .map((a) => a.trim())
    .filter(Boolean);

/** 保存前的校验：返回第一条问题（给人看的一句话），没有问题返回 null。时间语义由服务端判。 */
export function problemOf(kind: TaskKind, d: Editable): string | null {
  if (d.name.trim() === "") return "名称不能为空";
  if (d.name.trim().length > NAME_MAX) return `名称最多 ${NAME_MAX} 个字符`;
  if (d.when === "cron" && d.cron.trim() === "") return "cron 表达式不能为空";
  if (d.when === "at" && Number.isNaN(Date.parse(d.at)))
    return "选一个运行时间";
  if (kind === "script") {
    if (d.command.trim() === "") return "命令不能为空";
    if (int(d.timeout, 1, TIMEOUT_MAX) === null)
      return `超时是 1 到 ${TIMEOUT_MAX} 之间的秒数`;
  } else {
    if (d.prompt.trim() === "") return "提示词不能为空";
    if (kind === "session" && int(d.maxMinutes, 1, MAX_MINUTES_MAX) === null)
      return `最长运行时间是 1 到 ${MAX_MINUTES_MAX} 之间的分钟数`;
  }
  return null;
}

const scheduleOf = (d: Editable): ScheduleInput =>
  d.when === "at"
    ? { at: new Date(d.at).toISOString() }
    : {
        cron: d.cron.trim(),
        ...(d.timezone.trim() ? { timezone: d.timezone.trim() } : {}),
      };

/** 只发有变化的部分；spec 整个替换，所以这一类里任何一项变了就带上完整的 spec。 */
export function patchOf(t: TaskView, d: Editable): TaskPatch {
  const was = editableOf(t);
  const patch: TaskPatch = {};
  if (d.name.trim() !== was.name) patch.name = d.name.trim();
  if (d.description !== was.description) patch.description = d.description;
  if (d.notify !== was.notify) patch.notify = d.notify;
  if (d.catchUp !== was.catchUp) patch.catchUp = d.catchUp;
  if (
    d.when !== was.when ||
    d.cron !== was.cron ||
    d.timezone !== was.timezone ||
    d.at !== was.at
  )
    patch.schedule = scheduleOf(d);
  if (t.kind === "session" && d.workspaceId !== was.workspaceId)
    patch.workspaceId = d.workspaceId || null;
  if (t.kind !== "wake" && d.app !== was.app) patch.app = d.app || null;

  if (t.kind === "script") {
    if (
      d.host !== was.host ||
      d.command !== was.command ||
      d.args !== was.args ||
      d.cwd !== was.cwd ||
      d.timeout !== was.timeout ||
      d.deliverTo !== was.deliverTo ||
      d.deliverMode !== was.deliverMode
    )
      patch.spec = {
        ...t.spec,
        host: d.host,
        command: d.command.trim(),
        args: argList(d.args),
        cwd: d.cwd.trim() || null,
        timeoutSec: int(d.timeout, 1, TIMEOUT_MAX) ?? t.spec.timeoutSec,
        deliver: d.deliverTo
          ? { sessionId: d.deliverTo, mode: d.deliverMode }
          : null,
      };
  } else if (t.kind === "session") {
    if (
      d.prompt !== was.prompt ||
      d.tier !== was.tier ||
      d.maxMinutes !== was.maxMinutes
    )
      patch.spec = {
        ...t.spec,
        prompt: d.prompt,
        config: { ...t.spec.config, permissionTier: d.tier },
        maxMinutes: int(d.maxMinutes, 1, MAX_MINUTES_MAX) ?? t.spec.maxMinutes,
      };
  } else if (d.prompt !== was.prompt) {
    patch.spec = { ...t.spec, prompt: d.prompt };
  }
  return patch;
}

/** 新建：缺省的 spec 项（环境变量、会话配置、预设）由服务端补。 */
export function newTaskOf(kind: "script" | "session", d: Editable): NewTask {
  const common = {
    name: d.name.trim(),
    description: d.description,
    schedule: scheduleOf(d),
    notify: d.notify,
    catchUp: d.catchUp,
    ...(d.app ? { app: d.app } : {}),
  };
  if (kind === "script")
    return {
      ...common,
      kind,
      spec: {
        host: d.host,
        command: d.command.trim(),
        args: argList(d.args),
        ...(d.cwd.trim() ? { cwd: d.cwd.trim() } : {}),
        timeoutSec: int(d.timeout, 1, TIMEOUT_MAX) ?? 600,
        ...(d.deliverTo
          ? { deliver: { sessionId: d.deliverTo, mode: d.deliverMode } }
          : {}),
      },
    };
  return {
    ...common,
    kind,
    ...(d.workspaceId ? { workspaceId: d.workspaceId } : {}),
    spec: {
      prompt: d.prompt,
      config: {
        model: { mode: "follow-default" },
        capabilities: null,
        permissionTier: d.tier,
      },
      maxMinutes: int(d.maxMinutes, 1, MAX_MINUTES_MAX) ?? 30,
    },
  };
}

/** 「用会话调整」的开场草稿：给模型看，所以是英文；用户接着写想改什么。 */
export function adjustDraft(t: Pick<TaskView, "name" | "kind">): string {
  return `I want to adjust the scheduled ${t.kind} task "${t.name}". Read it and its recent runs with task_list name="${t.name}" first, then change it with task_update after we agree on what to change.\n\nWhat I want changed: `;
}
