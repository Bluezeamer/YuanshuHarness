// 自动化组里的任务工具（schedule.md §6）：agent 经 task_create / task_list / task_update / task_delete / task_run
// 建、查、改、删、立即运行定时任务。创建、修改、删除、运行都要用户批准（卡片写明做什么）；
// 一次性的自唤醒（给自己设个闹钟）免批准，每个会话待触发的最多 5 个。参数是扁平的，换成嵌套形状后交给 input.ts 校验。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { HttpError } from "../lib/http-error.js";
import type { PromptResult, PromptSpec } from "../session/prompts.js";
import type { ConfigBody } from "../store/session-configs.js";
import type { TaskPatch } from "../store/tasks.js";
import {
  type NewTaskInput,
  parseNewTask,
  parseTaskPatch,
  type ScheduleInput,
  type TaskPatchInput,
} from "./input.js";
import { type TaskService, TOO_FREQUENT } from "./service.js";
import {
  type CardNames,
  createCard,
  deleteCard,
  runCard,
  updateCard,
} from "./task-cards.js";
import { taskDetail, taskLine } from "./task-report.js";
import type {
  CatchUp,
  NotifyMode,
  ScriptSpec,
  TaskKind,
  TaskRecord,
  TaskSchedule,
} from "./types.js";

/** 调用任务工具的会话：会话任务的配置快照、工作区与唤醒的目标都取自它。 */
export interface TaskCaller {
  sessionId: string;
  workspaceId: string | null;
  /** 会话此刻的配置；档位不继承，会话任务固定 auto。 */
  config: ConfigBody | null;
  promptPresetId: string | null;
  modePresetIds: string[];
}

export interface TaskToolsDeps {
  /** 每次现取：任务服务在会话之后才建好。 */
  service: () => Pick<
    TaskService,
    | "list"
    | "byName"
    | "check"
    | "plan"
    | "create"
    | "update"
    | "remove"
    | "runNow"
    | "runs"
    | "running"
  >;
  ask: (spec: PromptSpec, signal?: AbortSignal) => Promise<PromptResult>;
  /** 完全允许档或工具规则放行：不问。 */
  auto: (tool: string) => boolean;
  /** 审计：做了或被拒了。 */
  audit: (rec: { op: string; summary: string; ok: boolean }) => void;
  caller: () => TaskCaller;
  /** 主机名（`server`、会话里可见的连接名）→ 环境 id；不认识抛 Error，信息直接给模型看。 */
  resolveHost: (label: string) => string;
  names: CardNames;
}

/** 每个会话待触发的自唤醒上限。 */
export const ALARM_MAX = 5;

const HOWTO_WAIT =
  "Waits shorter than 5 minutes belong to the agent itself: start the work with job_start and wait for its callback, or use job_remind. Use after or at only for 5 minutes or more.";

interface Flat {
  kind?: TaskKind;
  name: string;
  rename_to?: string;
  description?: string;
  cron?: string;
  at?: string;
  after?: string;
  timezone?: string;
  prompt?: string;
  host?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  timeout_s?: number;
  deliver?: "notice" | "wake" | "off";
  notify?: NotifyMode;
  catch_up?: CatchUp;
  app?: string;
  enabled?: boolean;
}

const SCRIPT_ONLY = [
  "host",
  "command",
  "args",
  "cwd",
  "timeout_s",
  "deliver",
] as const;

const text = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  details: {},
});

const fail = (message: string): never => {
  throw new HttpError("bad_request", message, 400);
};

// 参数只适用于某一类任务：写错类型时点名，不猜
function checkApplies(kind: TaskKind, p: Flat, creating: boolean): void {
  if (kind === "script") {
    if (p.prompt !== undefined)
      fail("prompt is not used by kind=script: it runs command");
    if (creating && p.command === undefined)
      fail("kind=script requires command");
    return;
  }
  const used = SCRIPT_ONLY.filter((k) => p[k] !== undefined);
  if (used.length) fail(`${used.join(", ")} only apply to kind=script`);
  if (creating && p.prompt === undefined) fail(`kind=${kind} requires prompt`);
}

// 触发：给了 cron / at / after 之一；只给 timezone 时沿用现有的 cron
function scheduleOf(
  p: Flat,
  current?: TaskSchedule,
): ScheduleInput | undefined {
  const given = p.cron ?? p.at ?? p.after;
  if (given === undefined && p.timezone === undefined) return undefined;
  if (given === undefined) {
    if (current && "cron" in current)
      return { cron: current.cron, timezone: p.timezone as string };
    return fail("timezone only goes with cron");
  }
  return {
    ...(p.cron === undefined ? {} : { cron: p.cron }),
    ...(p.at === undefined ? {} : { at: p.at }),
    ...(p.after === undefined ? {} : { after: p.after }),
    ...(p.timezone === undefined ? {} : { timezone: p.timezone }),
  } as ScheduleInput;
}

const isOneOff = (s: TaskSchedule) => "at" in s;

export function taskToolsExtension(deps: TaskToolsDeps): ExtensionFactory {
  const svc = deps.service;

  // 自唤醒：一次性、叫醒调用会话自己的 wake 任务，等于设个闹钟，免批准
  const isAlarm = (t: {
    kind: TaskKind;
    schedule: TaskSchedule;
    spec: unknown;
  }) =>
    t.kind === "wake" &&
    isOneOff(t.schedule) &&
    (t.spec as { targetSessionId: string }).targetSessionId ===
      deps.caller().sessionId;

  const pendingAlarms = () =>
    svc()
      .list()
      .filter((t) => t.enabled && isAlarm(t) && t.origin.by === "agent").length;

  const problem = (what: string, e: unknown) => {
    if (e instanceof HttpError)
      return text(
        `Could not ${what}: ${e.message}${e.code === TOO_FREQUENT ? ` ${HOWTO_WAIT}` : ""}`,
      );
    if (e instanceof Error) return text(`Could not ${what}: ${e.message}`);
    throw e;
  };

  const declined = (r: PromptResult, what: string) => {
    deps.audit({ op: what, summary: `deny ${what}`, ok: false });
    return text(
      r.outcome === "timeout"
        ? "The user did not answer; nothing was changed."
        : r.outcome === "cancelled"
          ? "The approval was cancelled; nothing was changed."
          : `The user declined.${r.text?.trim() ? ` They wrote: ${r.text}` : ""}`,
    );
  };

  // 问用户；放行返回 null，否则返回给模型的拒绝文字
  async function approve(
    tool: string,
    card: PromptSpec,
    light: boolean,
    signal?: AbortSignal,
  ) {
    if (light || deps.auto(tool)) return null;
    const r = await deps.ask(card, signal);
    return r.outcome === "answered" && r.optionId === "allow"
      ? null
      : declined(r, tool);
  }

  // 会话任务：配置取调用会话此刻的快照（档位固定 auto），工作区取它的工作区
  function sessionBody(p: Flat) {
    const c = deps.caller();
    return {
      ...(c.workspaceId === null ? {} : { workspaceId: c.workspaceId }),
      spec: {
        prompt: p.prompt,
        config: {
          model: c.config?.model ?? { mode: "follow-default" },
          capabilities: c.config?.capabilities ?? null,
          permissionTier: "auto",
        },
        promptPresetId: c.promptPresetId,
        modePresetIds: c.modePresetIds,
      },
    };
  }

  function buildCreate(p: Flat): NewTaskInput {
    const kind = p.kind;
    if (kind === undefined) return fail("kind is required");
    checkApplies(kind, p, true);
    const common = {
      kind,
      name: p.name,
      ...(p.description === undefined ? {} : { description: p.description }),
      schedule: scheduleOf(p) ?? {},
      ...(p.notify === undefined ? {} : { notify: p.notify }),
      ...(p.catch_up === undefined ? {} : { catchUp: p.catch_up }),
      ...(p.app === undefined ? {} : { app: p.app }),
    };
    const rest =
      kind === "script"
        ? {
            spec: {
              host: deps.resolveHost(p.host ?? "server"),
              command: p.command,
              args: p.args,
              cwd: p.cwd,
              timeoutSec: p.timeout_s,
              // 目标只能是调用它的会话自己（与 wake 任务同一约定）
              deliver: deliverOf(p.deliver),
            },
          }
        : kind === "session"
          ? sessionBody(p)
          : {
              spec: {
                targetSessionId: deps.caller().sessionId,
                prompt: p.prompt,
              },
            };
    return parseNewTask({ ...common, ...rest });
  }

  function buildPatch(task: TaskRecord, p: Flat): TaskPatchInput {
    checkApplies(task.kind, p, false);
    const body: Record<string, unknown> = {};
    if (p.rename_to !== undefined) body.name = p.rename_to;
    if (p.description !== undefined) body.description = p.description;
    const schedule = scheduleOf(p, task.schedule);
    if (schedule) body.schedule = schedule;
    if (p.notify !== undefined) body.notify = p.notify;
    if (p.catch_up !== undefined) body.catchUp = p.catch_up;
    // 空串取消挂靠
    if (p.app !== undefined) body.app = p.app === "" ? null : p.app;
    if (p.enabled !== undefined) body.enabled = p.enabled;
    // spec 整个替换：现有的与给了的合并
    const overrides: Record<string, unknown> = {};
    if (p.host !== undefined) overrides.host = deps.resolveHost(p.host);
    if (p.command !== undefined) overrides.command = p.command;
    if (p.args !== undefined) overrides.args = p.args;
    if (p.cwd !== undefined) overrides.cwd = p.cwd;
    if (p.timeout_s !== undefined) overrides.timeoutSec = p.timeout_s;
    if (p.deliver !== undefined)
      overrides.deliver = p.deliver === "off" ? null : deliverOf(p.deliver);
    if (p.prompt !== undefined) overrides.prompt = p.prompt;
    if (Object.keys(overrides).length)
      body.spec = { ...task.spec, ...overrides };
    if (Object.keys(body).length === 0)
      return fail("nothing to change: give at least one field to update");
    return parseTaskPatch(body, task.kind);
  }

  // 交付的目标与 wake 任务同一个约定：只能是调用它的会话自己；off 与不给都不交付
  const deliverOf = (
    mode: "notice" | "wake" | "off" | undefined,
  ): ScriptSpec["deliver"] =>
    mode === "notice" || mode === "wake"
      ? { sessionId: deps.caller().sessionId, mode }
      : null;

  const describeTask = (t: TaskRecord) =>
    taskDetail(t, svc().runs(t.id, 5), svc().running(t.id), deps.names.host);

  const nameProp = {
    type: "string",
    minLength: 1,
    maxLength: 64,
    description:
      "Task name (unique, case-insensitive); tasks are addressed by name",
  };
  const settings = {
    description: { type: "string", maxLength: 2000 },
    cron: {
      type: "string",
      description:
        'Five-field cron (minute hour day month weekday), e.g. "0 8 * * *" for every day at 08:00',
    },
    at: {
      type: "string",
      description:
        'One-off time as ISO 8601 with a timezone offset, e.g. "2026-12-01T09:00:00+08:00"',
    },
    after: {
      type: "string",
      description:
        'One-off relative time: a number plus m, h or d, e.g. "90m", "2h", "3d" (up to 365d). Fires once; use cron to repeat',
    },
    timezone: {
      type: "string",
      description:
        "IANA timezone for cron (default: the server's timezone), e.g. Asia/Shanghai",
    },
    prompt: {
      type: "string",
      description:
        "kind=session: the instructions each run starts with. kind=wake: the message injected into this session when it fires",
    },
    host: {
      type: "string",
      description:
        'kind=script: host to run on: "server" (default) or a connection name shown in your directory list',
    },
    command: {
      type: "string",
      description:
        "kind=script: shell command line (pipes and redirects allowed)",
    },
    args: {
      type: "array",
      items: { type: "string" },
      description:
        "kind=script: extra arguments, each quoted and appended to command",
    },
    cwd: {
      type: "string",
      description:
        "kind=script: working directory on the host (default: a directory owned by the task)",
    },
    timeout_s: {
      type: "integer",
      minimum: 1,
      maximum: 21600,
      description:
        "kind=script: timeout in seconds (default 600, at most 6 hours)",
    },
    deliver: {
      type: "string",
      enum: ["notice", "wake", "off"],
      description:
        'kind=script: after a successful run, put the command\'s output (stdout and stderr combined, last 1000 characters) into THIS session. "notice" records it in the conversation without starting a model turn (cheap; use it for reports the user reads later), "wake" also starts a turn so you respond to it. "off" (task_update only) removes it. When set, notify defaults to "done" so the user\'s phone is alerted with the output.',
    },
    notify: {
      type: "string",
      enum: ["failure", "done", "none"],
      description:
        "When to push a notification to the user: failure (default: failed, timed out or refused actions), done (also on success), none",
    },
    catch_up: {
      type: "string",
      enum: ["none", "once"],
      description:
        "Run once when the server was down at fire time: none (cron default) or once (one-off default)",
    },
    app: {
      type: "string",
      description:
        "Attach the task to a registered app (kind=script or session). Each run may then change that app's files; a script defaults to the app directory and gets APP_DATA (the app's data directory). A script task attached to an app runs on the host \"server\". Empty string on task_update detaches",
    },
  };

  return (pi) => {
    pi.registerTool({
      name: "task_create",
      label: "创建定时任务",
      description: `Create a scheduled task that fires by itself later. kind=script runs a shell command on a host (no model). kind=session starts a NEW unattended session with prompt each time it fires; it cannot ask the user, actions that need approval are refused, and it cannot create or change tasks. kind=wake injects prompt into THIS session at a future time, to look at something that is not available now. Give exactly one trigger: cron, at or after. session and wake tasks need at least 5 minutes between firings. ${HOWTO_WAIT} The user approves every creation; a one-off wake aimed at this session is a light alarm that needs no approval (at most ${ALARM_MAX} pending per session). Examples: {kind:"script", name:"backup", cron:"0 3 * * *", command:"tar czf ~/b.tgz ~/docs"}; {kind:"session", name:"daily-news", cron:"0 8 * * *", prompt:"Summarize today's tech news into ~/news.md"}; {kind:"wake", name:"check-build", after:"2h", prompt:"Check whether the build has finished"}.`,
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["script", "session", "wake"] },
          name: nameProp,
          ...settings,
        },
        required: ["kind", "name"],
      } as never,
      async execute(_id, params, signal) {
        let input: NewTaskInput;
        let schedule: TaskSchedule;
        try {
          input = buildCreate(params as Flat);
          schedule = svc().check(input);
        } catch (e) {
          return problem("create the task", e);
        }
        const light = isAlarm({ ...input, schedule });
        if (light && pendingAlarms() >= ALARM_MAX)
          return text(
            `This session already has ${ALARM_MAX} pending wake-ups. Wait for one to fire or delete one with task_delete.`,
          );
        const refused = await approve(
          "task_create",
          createCard(input, schedule, deps.names, new Date()),
          light,
          signal,
        );
        if (refused) return refused;
        let task: TaskRecord;
        try {
          task = svc().create(input, {
            by: "agent",
            sessionId: deps.caller().sessionId,
          });
        } catch (e) {
          return problem("create the task", e);
        }
        deps.audit({
          op: "task_create",
          summary: `task_create: ${task.name} (${task.kind})`,
          ok: true,
        });
        return text(
          [
            `Created ${task.kind} task "${task.name}". Next run: ${task.nextAt}.`,
            ...(task.kind === "session"
              ? [
                  `Each run starts a new unattended session; its final reply is kept in the run record: read it with task_list name="${task.name}".`,
                ]
              : []),
          ].join("\n"),
        );
      },
    });

    pi.registerTool({
      name: "task_list",
      label: "查看定时任务",
      description:
        "List scheduled tasks, one per line: name, kind, trigger, state, next run. Give name for one task in detail: its settings, recent runs and the actions that were refused in them, so a later session can pick the task up.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Show this one task in detail instead of the list",
          },
        },
      } as never,
      async execute(_id, params) {
        const { name } = params as { name?: string };
        try {
          if (name !== undefined) return text(describeTask(svc().byName(name)));
          const all = svc().list();
          return text(
            all.length
              ? all.map((t) => taskLine(t, svc().running(t.id))).join("\n")
              : "No scheduled tasks.",
          );
        } catch (e) {
          return problem("list tasks", e);
        }
      },
    });

    pi.registerTool({
      name: "task_update",
      label: "修改定时任务",
      description:
        "Change a scheduled task; the user approves each change. Give name to find the task and only the fields to change (the same fields as task_create except kind; prompt and command replace the old text). rename_to renames it. enabled=false pauses it, enabled=true resumes it (the next run is counted from now, missed runs are not made up). A task keeps its kind. Changing the trigger obeys the same 5-minute rule as task_create.",
      parameters: {
        type: "object",
        properties: {
          name: nameProp,
          rename_to: { ...nameProp, description: "New name" },
          enabled: {
            type: "boolean",
            description: "false pauses the task, true resumes it",
          },
          ...settings,
        },
        required: ["name"],
      } as never,
      async execute(_id, params, signal) {
        const p = params as Flat;
        let task: TaskRecord;
        let patch: TaskPatchInput;
        let planned: TaskPatch;
        try {
          task = svc().byName(p.name);
          patch = buildPatch(task, p);
          planned = svc().plan(task, patch);
        } catch (e) {
          return problem("update the task", e);
        }
        const after = {
          kind: task.kind,
          schedule: planned.schedule ?? task.schedule,
          spec: planned.spec ?? task.spec,
        };
        const refused = await approve(
          "task_update",
          updateCard(task, planned, deps.names),
          isAlarm(after),
          signal,
        );
        if (refused) return refused;
        try {
          const updated = svc().update(task.id, patch);
          deps.audit({
            op: "task_update",
            summary: `task_update: ${task.name}`,
            ok: true,
          });
          return text(
            `Updated task "${updated.name}". ${updated.enabled ? `Next run: ${updated.nextAt}.` : `It is paused (${updated.pausedReason}).`}`,
          );
        } catch (e) {
          return problem("update the task", e);
        }
      },
    });

    pi.registerTool({
      name: "task_delete",
      label: "删除定时任务",
      description:
        "Delete a scheduled task together with its run records, script logs and the run sessions the user has not taken over (a run session in which the user has written stays). The user approves. A task that is running cannot be deleted.",
      parameters: {
        type: "object",
        properties: { name: nameProp },
        required: ["name"],
      } as never,
      async execute(_id, params, signal) {
        let task: TaskRecord;
        try {
          task = svc().byName((params as Flat).name);
        } catch (e) {
          return problem("delete the task", e);
        }
        const refused = await approve(
          "task_delete",
          deleteCard(task),
          isAlarm(task),
          signal,
        );
        if (refused) return refused;
        try {
          await svc().remove(task.id);
        } catch (e) {
          return problem("delete the task", e);
        }
        deps.audit({
          op: "task_delete",
          summary: `task_delete: ${task.name}`,
          ok: true,
        });
        return text(
          `Deleted task "${task.name}" with its run records and unclaimed run sessions.`,
        );
      },
    });

    pi.registerTool({
      name: "task_run",
      label: "运行定时任务",
      description:
        "Run a scheduled task once now, in the background; the user approves. It does not change the task's schedule. The call returns at once: look at the outcome later with task_list name=<task>.",
      parameters: {
        type: "object",
        properties: { name: nameProp },
        required: ["name"],
      } as never,
      async execute(_id, params, signal) {
        let task: TaskRecord;
        try {
          task = svc().byName((params as Flat).name);
        } catch (e) {
          return problem("run the task", e);
        }
        const refused = await approve(
          "task_run",
          runCard(task, deps.names),
          isAlarm(task),
          signal,
        );
        if (refused) return refused;
        try {
          const run = await svc().runNow(task.id);
          deps.audit({
            op: "task_run",
            summary: `task_run: ${task.name}`,
            ok: true,
          });
          return text(
            `Started a run of task "${task.name}" (run ${run.id}). It runs in the background: check the outcome later with task_list name="${task.name}".`,
          );
        } catch (e) {
          return problem("run the task", e);
        }
      },
    });
  };
}
