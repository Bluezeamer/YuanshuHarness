// 任务工具的批准卡片（给用户看，中文）：写明要做什么，用户据此批准。
import type { PromptSpec } from "../session/prompts.js";
import type { TaskPatch } from "../store/tasks.js";
import { describeSchedule, upcomingText } from "./describe.js";
import type { NewTaskInput } from "./input.js";
import { commandLine } from "./run-script.js";
import type {
  CatchUp,
  NotifyMode,
  ScriptSpec,
  SessionSpec,
  TaskKind,
  TaskRecord,
  TaskSchedule,
  WakeSpec,
} from "./types.js";

const KIND: Record<TaskKind, string> = {
  script: "脚本任务（在主机上运行一条命令，不用模型）",
  session: "会话任务（每次触发新建一个会话，无人值守）",
  wake: "唤醒任务（往一个已有会话注入提示词）",
};
const NOTIFY: Record<NotifyMode, string> = {
  failure: "失败、超时或有动作被拒时推送",
  done: "每次运行结束都推送",
  none: "不推送",
};
const CATCH_UP: Record<CatchUp, string> = {
  none: "停机错过的触发不补跑",
  once: "停机错过的触发补跑一次",
};

// 交付：成功运行的输出进调用它的会话（仅记录，或让它回应）；旧数据里没有这个字段，按真值判断
const deliverLabel = (deliver: ScriptSpec["deliver"] | undefined) =>
  !deliver
    ? "无"
    : deliver.mode === "wake"
      ? "运行成功后把输出放进本会话，并让模型回应"
      : "运行成功后把输出放进本会话（仅记录，不触发模型）";

type Spec = ScriptSpec | SessionSpec | WakeSpec;

/** 卡片里要把引用翻成人话：环境 id → 主机名，会话 id → 「本会话」或 id。 */
export interface CardNames {
  host(envId: string): string;
  session(sessionId: string): string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function contentLines(
  spec: Spec,
  names: CardNames,
  app: string | null,
): string[] {
  if ("command" in spec)
    return [
      `主机：${names.host(spec.host)}`,
      `命令：${clip(commandLine(spec.command, spec.args), 500)}`,
      `目录：${spec.cwd ?? (app ? "默认（应用目录）" : "默认（任务自己的目录）")}`,
      `超时：${spec.timeoutSec} 秒`,
    ];
  if ("targetSessionId" in spec)
    return [
      `目标：${names.session(spec.targetSessionId)}`,
      `提示词：${clip(spec.prompt, 600)}`,
    ];
  return [
    `提示词：${clip(spec.prompt, 600)}`,
    "权限：无人值守，由审批模型把关；需要人工批准的动作会被拒绝",
  ];
}

const appLine = (app: string) =>
  `应用：${app}（每次运行都可以修改这个应用的文件；运行时的数据目录是 $APP_DATA）`;

const card = (
  tool: string,
  title: string,
  lines: string[],
  allow: string,
  summary: string,
): PromptSpec => ({
  source: "approval",
  input: "text",
  title,
  body: lines.join("\n"),
  options: [
    { id: "allow", label: allow },
    { id: "deny", label: "拒绝" },
  ],
  detail: { tool, summary },
});

const whenLines = (schedule: TaskSchedule, now: Date): string[] => [
  `触发：${describeSchedule(schedule)}`,
  `接下来：${upcomingText(schedule, now).join("、") || "没有了"}`,
];

// 交付型的脚本任务创建时推送缺省改成 done（service.ts 的 create 同一份规则），卡片要照实写
const defaultNotify = (input: NewTaskInput): NotifyMode =>
  input.kind === "script" && input.spec.deliver ? "done" : "failure";

export function createCard(
  input: NewTaskInput,
  schedule: TaskSchedule,
  names: CardNames,
  now: Date,
): PromptSpec {
  return card(
    "task_create",
    `创建定时任务「${input.name}」？`,
    [
      `类型：${KIND[input.kind]}`,
      ...whenLines(schedule, now),
      ...(input.app ? [appLine(input.app)] : []),
      ...(input.kind === "script" && input.spec.deliver
        ? [`交付：${deliverLabel(input.spec.deliver)}`]
        : []),
      ...contentLines(input.spec, names, input.app ?? null),
      `推送：${NOTIFY[input.notify ?? defaultNotify(input)]}`,
      `补跑：${CATCH_UP[input.catchUp ?? ("at" in schedule ? "once" : "none")]}`,
      ...(input.kind === "script"
        ? ["命令现在批准一次，之后每次触发都直接运行，不再询问。"]
        : []),
    ],
    "创建",
    `${input.kind}: ${input.name}`,
  );
}

// 改动的逐项前后对比；没写进 patch 的字段没有变
function changeLines(
  task: TaskRecord,
  p: TaskPatch,
  names: CardNames,
): string[] {
  const out: string[] = [];
  if (p.name !== undefined && p.name !== task.name)
    out.push(`名称：${task.name} → ${p.name}`);
  if (p.description !== undefined) out.push("描述：已修改");
  if (p.schedule)
    out.push(
      `触发：${describeSchedule(task.schedule)} → ${describeSchedule(p.schedule)}`,
    );
  if (p.notify !== undefined && p.notify !== task.notify)
    out.push(`推送：${NOTIFY[task.notify]} → ${NOTIFY[p.notify]}`);
  if (p.catchUp !== undefined && p.catchUp !== task.catchUp)
    out.push(`补跑：${CATCH_UP[task.catchUp]} → ${CATCH_UP[p.catchUp]}`);
  if (p.app !== undefined && p.app !== task.app)
    out.push(
      p.app === null
        ? `应用：${task.app} → 不挂应用`
        : `应用：${task.app ?? "不挂应用"} → ${p.app}（每次运行都可以修改它的文件）`,
    );
  if (p.enabled === false) out.push("暂停任务");
  if (p.enabled === true) out.push("继续任务（从现在起计算下一次，不补跑）");
  if (p.spec) {
    const before = contentLines(task.spec, names, task.app);
    const after = contentLines(
      p.spec,
      names,
      p.app === undefined ? task.app : p.app,
    );
    for (const [i, line] of after.entries())
      if (line !== before[i]) out.push(`${before[i] ?? ""} → ${line}`);
    if ("command" in p.spec) {
      const was = task.kind === "script" ? task.spec.deliver : null;
      if (deliverLabel(was) !== deliverLabel(p.spec.deliver))
        out.push(
          `交付：${deliverLabel(was)} → ${deliverLabel(p.spec.deliver)}`,
        );
    }
  }
  return out;
}

export function updateCard(
  task: TaskRecord,
  p: TaskPatch,
  names: CardNames,
): PromptSpec {
  const lines = changeLines(task, p, names);
  return card(
    "task_update",
    `修改定时任务「${task.name}」？`,
    [`类型：${KIND[task.kind]}`, ...(lines.length ? lines : ["（没有变化）"])],
    "修改",
    task.name,
  );
}

export function deleteCard(task: TaskRecord): PromptSpec {
  return card(
    "task_delete",
    `删除定时任务「${task.name}」？`,
    [
      `类型：${KIND[task.kind]}`,
      `触发：${describeSchedule(task.schedule)}`,
      "会连带删除它的运行记录、脚本日志与还没转正的运行会话；你在里面发过话的会话留着。",
    ],
    "删除",
    task.name,
  );
}

export function runCard(task: TaskRecord, names: CardNames): PromptSpec {
  return card(
    "task_run",
    `立即运行定时任务「${task.name}」？`,
    [
      `类型：${KIND[task.kind]}`,
      ...contentLines(task.spec, names, task.app),
      "只运行这一次，不影响原有的触发时间。",
    ],
    "运行",
    task.name,
  );
}
