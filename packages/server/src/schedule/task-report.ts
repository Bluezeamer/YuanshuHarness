// task_list 给模型看的文字（英文）：一行一个任务，或一个任务的详情与近期运行（含被拒动作，供后来的会话接手）。
import { commandLine } from "./run-script.js";
import type { TaskRecord, TaskRun, TaskSchedule } from "./types.js";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

const scheduleText = (s: TaskSchedule): string =>
  "cron" in s ? `cron "${s.cron}" (${s.timezone})` : `at ${s.at}`;

const stateText = (t: TaskRecord, running: boolean): string =>
  running
    ? "running"
    : t.enabled
      ? "active"
      : `paused (${t.pausedReason ?? "user"})`;

/** 列表里的一行。 */
export function taskLine(t: TaskRecord, running: boolean): string {
  return [
    `- ${t.name} [${t.kind}]${t.app ? ` app ${t.app}` : ""} ${scheduleText(t.schedule)}`,
    stateText(t, running),
    t.nextAt ? `next ${t.nextAt}` : "no next run",
    t.lastRunAt ? `last fired ${t.lastRunAt}` : "never fired",
  ].join(" · ");
}

function contentLines(t: TaskRecord, hostName: (envId: string) => string) {
  const { spec } = t;
  if ("command" in spec)
    return [
      `Host: ${hostName(spec.host)}`,
      `Command: ${clip(commandLine(spec.command, spec.args), 500)}`,
      `Directory: ${spec.cwd ?? (t.app ? `(the app directory of "${t.app}")` : "(the task's own directory)")}`,
      `Timeout: ${spec.timeoutSec} s`,
      ...(spec.deliver
        ? [
            `Deliver: ${spec.deliver.mode} into session ${spec.deliver.sessionId}`,
          ]
        : []),
    ];
  if ("targetSessionId" in spec)
    return [
      `Target session: ${spec.targetSessionId}`,
      `Prompt: ${clip(spec.prompt, 500)}`,
    ];
  return [
    `Prompt: ${clip(spec.prompt, 500)}`,
    `Time limit: ${spec.maxMinutes} minutes`,
  ];
}

function runLines(r: TaskRun): string[] {
  const head = `- ${r.startedAt} ${r.trigger} ${r.status}${r.summary ? `: ${clip(r.summary.replace(/\s+/g, " "), 200)}` : ""}`;
  const refused = r.denials
    .slice(0, 5)
    .map(
      (d) =>
        `  refused: ${d.tool} ${clip(d.summary, 120)} — ${clip(d.reason, 160)} (appeal: ${d.appeal})`,
    );
  return [head, ...refused];
}

/** 一个任务的详情：设置、近期运行与被拒动作。 */
export function taskDetail(
  t: TaskRecord,
  runs: TaskRun[],
  running: boolean,
  hostName: (envId: string) => string,
): string {
  return [
    `Task "${t.name}" [${t.kind}] id ${t.id}`,
    ...(t.description ? [`Description: ${t.description}`] : []),
    `Trigger: ${scheduleText(t.schedule)}`,
    `State: ${stateText(t, running)}; next run ${t.nextAt ?? "none"}; ${t.failures} consecutive failures`,
    `Notify: ${t.notify}; catch up: ${t.catchUp}`,
    ...(t.app ? [`App: ${t.app} (each run may change its files)`] : []),
    `Created by: ${t.origin.by === "user" ? "the user" : `agent session ${t.origin.sessionId}`}`,
    ...contentLines(t, hostName),
    runs.length ? "Recent runs (newest first):" : "No runs yet.",
    ...runs.flatMap(runLines),
  ].join("\n");
}
