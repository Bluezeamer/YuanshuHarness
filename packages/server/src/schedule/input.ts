// 任务的外部输入（REST 与之后的 agent 工具共用）：JSON 变成带类型的输入，形状不对抛 400。
// 只管形状与默认值；时间的语义（cron 是否合法、最短间隔）与引用是否存在由 service.ts 判。
import { SERVER_HOST_ID } from "../env/host-id.js";
import { HttpError } from "../lib/http-error.js";
import { isObject, str } from "../lib/validate.js";
import { isTier } from "../permission/tier.js";
import { LOCAL_ENV_ID } from "../store/environments.js";
import { parseEntries } from "../store/mcp.js";
import type { ConfigBody } from "../store/session-configs.js";
import {
  CATCH_UP_MODES,
  type CatchUp,
  DELIVER_MODES,
  type DeliverMode,
  NOTIFY_MODES,
  type NotifyMode,
  type ScriptDeliver,
  type ScriptSpec,
  type SessionSpec,
  TASK_KINDS,
  type TaskKind,
  type WakeSpec,
} from "./types.js";

export const NAME_MAX = 64;
export const TEXT_MAX = 20_000;
export const DEFAULT_TIMEOUT_SEC = 600;
export const MAX_TIMEOUT_SEC = 6 * 3600;
export const DEFAULT_MAX_MINUTES = 30;
export const MAX_MAX_MINUTES = 24 * 60;

/** cron（时区缺省取 Server 所在时区）、一次性时间点、相对时长，三种写法恰好给一个。 */
export type ScheduleInput =
  | { cron: string; timezone?: string }
  | { at: string }
  | { after: string };

export interface TaskFields {
  name: string;
  description: string;
  schedule: ScheduleInput;
  notify?: NotifyMode;
  catchUp?: CatchUp;
  workspaceId?: string | null;
  /** 挂在哪个应用上（script 与 session 任务）。 */
  app?: string;
}

export type NewTaskInput = TaskFields &
  (
    | { kind: "script"; spec: ScriptSpec }
    | { kind: "session"; spec: SessionSpec }
    | { kind: "wake"; spec: WakeSpec }
  );

/** 改任务：给了的字段才改；spec 整个替换；enabled 为 false 是用户暂停，为 true 是继续。 */
export interface TaskPatchInput {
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

const fail = (message: string): never => {
  throw new HttpError("bad_request", message, 400);
};

const oneOf = <T extends string>(
  v: unknown,
  all: readonly T[],
  field: string,
): T =>
  (all as readonly unknown[]).includes(v)
    ? (v as T)
    : fail(`${field} must be one of ${all.join(", ")}`);

const text = (v: unknown, field: string, max = TEXT_MAX): string =>
  str(v, max) ?? fail(`${field} must be 1-${max} characters`);

const description = (v: unknown): string =>
  typeof v === "string" && v.length <= 2000
    ? v
    : fail("description must be a string of at most 2000 characters");

const int = (v: unknown, field: string, min: number, max: number): number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
    ? v
    : fail(`${field} must be an integer from ${min} to ${max}`);

const optionalId = (v: unknown, field: string): string | null =>
  v === undefined || v === null ? null : text(v, field, 200);

const strings = (v: unknown, field: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string"))
    return fail(`${field} must be an array of strings`);
  return v as string[];
};

function parseSchedule(raw: unknown): ScheduleInput {
  if (!isObject(raw)) return fail("schedule must be an object");
  const given = ["cron", "at", "after"].filter((k) => raw[k] !== undefined);
  if (given.length !== 1) return fail("give exactly one of cron, at and after");
  if (raw.timezone !== undefined && given[0] !== "cron")
    return fail("timezone only goes with cron");
  if (given[0] === "cron")
    return {
      cron: text(raw.cron, "cron", 200),
      ...(raw.timezone === undefined
        ? {}
        : { timezone: text(raw.timezone, "timezone", 100) }),
    };
  if (given[0] === "at") return { at: text(raw.at, "at", 100) };
  return { after: text(raw.after, "after", 20) };
}

const DEFAULT_CONFIG: ConfigBody = {
  model: { mode: "follow-default" },
  capabilities: null,
  permissionTier: "auto",
};

// 创建时的会话配置快照；档位缺省 auto（schedule.md §5）
function parseConfig(raw: unknown): ConfigBody {
  if (raw === undefined) return DEFAULT_CONFIG;
  if (!isObject(raw)) return fail("config must be an object");
  const m = raw.model ?? { mode: "follow-default" };
  const model = !isObject(m)
    ? fail("config.model must be an object")
    : m.mode === "follow-default"
      ? ({ mode: "follow-default" } as const)
      : m.mode === "explicit"
        ? ({
            mode: "explicit",
            provider: text(m.provider, "config.model.provider", 200),
            model: text(m.model, "config.model.model", 200),
            reasoning: text(m.reasoning, "config.model.reasoning", 50),
          } as const)
        : fail("config.model.mode must be follow-default or explicit");
  const caps = raw.capabilities ?? null;
  const capabilities =
    caps === null
      ? null
      : Array.isArray(caps) && caps.every((c) => typeof c === "string")
        ? (caps as string[])
        : fail("config.capabilities must be an array of strings or null");
  const tier = raw.permissionTier ?? "auto";
  if (!isTier(tier))
    return fail("config.permissionTier must be rules, auto or full");
  return { model, capabilities, permissionTier: tier };
}

function parseScript(raw: Record<string, unknown>): ScriptSpec {
  const env = parseEntries(raw.env);
  if (typeof env === "string") return fail(`env: ${env}`);
  const host = text(raw.host, "host", 200);
  return {
    // server 是本机的对外别名，存的时候就用环境 id（schedule.md §2）
    host: host === SERVER_HOST_ID ? LOCAL_ENV_ID : host,
    command: text(raw.command, "command", 4096),
    args: strings(raw.args, "args"),
    env,
    cwd:
      raw.cwd === undefined || raw.cwd === null
        ? null
        : text(raw.cwd, "cwd", 4096),
    timeoutSec:
      raw.timeoutSec === undefined
        ? DEFAULT_TIMEOUT_SEC
        : int(raw.timeoutSec, "timeout seconds", 1, MAX_TIMEOUT_SEC),
    deliver: parseDeliver(raw.deliver),
  };
}

// 交付：缺省没有；给了就只认 notice / wake，模式缺省 notice
function parseDeliver(raw: unknown): ScriptDeliver | null {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) return fail("deliver must be an object");
  return {
    sessionId: text(raw.sessionId, "deliver.sessionId", 200),
    mode:
      raw.mode === undefined
        ? "notice"
        : oneOf<DeliverMode>(raw.mode, DELIVER_MODES, "deliver.mode"),
  };
}

function parseSession(raw: Record<string, unknown>): SessionSpec {
  return {
    prompt: text(raw.prompt, "prompt"),
    config: parseConfig(raw.config),
    promptPresetId: optionalId(raw.promptPresetId, "promptPresetId"),
    modePresetIds: strings(raw.modePresetIds, "modePresetIds"),
    maxMinutes:
      raw.maxMinutes === undefined
        ? DEFAULT_MAX_MINUTES
        : int(raw.maxMinutes, "max minutes", 1, MAX_MAX_MINUTES),
  };
}

function parseWake(raw: Record<string, unknown>): WakeSpec {
  return {
    targetSessionId: text(raw.targetSessionId, "targetSessionId", 200),
    prompt: text(raw.prompt, "prompt"),
  };
}

/** 按任务的 kind 解析 spec（创建与改 spec 共用）。 */
export function parseSpec(
  kind: TaskKind,
  raw: unknown,
): ScriptSpec | SessionSpec | WakeSpec {
  if (!isObject(raw)) return fail("spec must be an object");
  if (kind === "script") return parseScript(raw);
  return kind === "session" ? parseSession(raw) : parseWake(raw);
}

export function parseNewTask(body: unknown): NewTaskInput {
  if (!isObject(body)) return fail("the request body must be an object");
  const kind = oneOf(body.kind, TASK_KINDS, "kind");
  return {
    name: text(body.name, "name", NAME_MAX),
    description:
      body.description === undefined ? "" : description(body.description),
    schedule: parseSchedule(body.schedule),
    ...(body.notify === undefined
      ? {}
      : { notify: oneOf(body.notify, NOTIFY_MODES, "notify") }),
    ...(body.catchUp === undefined
      ? {}
      : { catchUp: oneOf(body.catchUp, CATCH_UP_MODES, "catchUp") }),
    ...(body.workspaceId === undefined
      ? {}
      : { workspaceId: optionalId(body.workspaceId, "workspaceId") }),
    ...(body.app === undefined ? {} : { app: text(body.app, "app", NAME_MAX) }),
    kind,
    spec: parseSpec(kind, body.spec),
  } as NewTaskInput;
}

export function parseTaskPatch(body: unknown, kind: TaskKind): TaskPatchInput {
  if (!isObject(body)) return fail("the request body must be an object");
  const out: TaskPatchInput = {};
  if (body.name !== undefined) out.name = text(body.name, "name", NAME_MAX);
  if (body.description !== undefined)
    out.description = description(body.description);
  if (body.schedule !== undefined) out.schedule = parseSchedule(body.schedule);
  if (body.notify !== undefined)
    out.notify = oneOf(body.notify, NOTIFY_MODES, "notify");
  if (body.catchUp !== undefined)
    out.catchUp = oneOf(body.catchUp, CATCH_UP_MODES, "catchUp");
  if (body.workspaceId !== undefined)
    out.workspaceId = optionalId(body.workspaceId, "workspaceId");
  if (body.app !== undefined)
    out.app = body.app === null ? null : text(body.app, "app", NAME_MAX);
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean")
      return fail("enabled must be a boolean");
    out.enabled = body.enabled;
  }
  if (body.spec !== undefined) out.spec = parseSpec(kind, body.spec);
  return out;
}
