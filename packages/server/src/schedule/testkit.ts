// 定时任务测试用的夹具：给 store / 调度器 / 运行器的测试共用。
import type { NewTask, RunPatch, TaskStore } from "../store/tasks.js";
import type { RunContextOf } from "./scheduler.js";
import type {
  ScriptSpec,
  SessionSpec,
  TaskKind,
  TaskRecord,
  WakeSpec,
} from "./types.js";

const base = {
  description: "",
  schedule: { cron: "* * * * *", timezone: "UTC" },
  enabled: true,
  pausedReason: null,
  app: null,
  notify: "failure",
  catchUp: "none",
  nextAt: "2026-03-01T00:01:00.000Z",
  origin: { by: "user" },
  workspaceId: null,
} as const;

export const scriptSpec = (over: Partial<ScriptSpec> = {}): ScriptSpec => ({
  host: "local",
  command: "echo hi",
  args: [],
  env: [],
  cwd: null,
  timeoutSec: 60,
  deliver: null,
  ...over,
});

export const sessionSpec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  prompt: "do the thing",
  config: {
    model: { mode: "follow-default" },
    capabilities: null,
    permissionTier: "auto",
  },
  promptPresetId: null,
  modePresetIds: [],
  maxMinutes: 30,
  ...over,
});

export const wakeSpec = (over: Partial<WakeSpec> = {}): WakeSpec => ({
  targetSessionId: "00000000-0000-7000-8000-000000000001",
  prompt: "wake up",
  ...over,
});

type Over = Partial<Omit<NewTask, "kind" | "spec">>;

export const scriptTask = (
  name: string,
  over: Over = {},
  spec: Partial<ScriptSpec> = {},
): Extract<NewTask, { kind: "script" }> => ({
  ...base,
  name,
  ...over,
  kind: "script",
  spec: scriptSpec(spec),
});

export const sessionTask = (
  name: string,
  over: Over = {},
  spec: Partial<SessionSpec> = {},
): Extract<NewTask, { kind: "session" }> => ({
  ...base,
  name,
  ...over,
  kind: "session",
  spec: sessionSpec(spec),
});

export const wakeTask = (
  name: string,
  over: Over = {},
  spec: Partial<WakeSpec> = {},
): Extract<NewTask, { kind: "wake" }> => ({
  ...base,
  name,
  ...over,
  kind: "wake",
  spec: wakeSpec(spec),
});

/** 给运行器单测造上下文：库里建好任务与一条 running 记录，patch 记下来。 */
export function runContext<K extends TaskKind>(
  store: TaskStore,
  newTask: Extract<NewTask, { kind: K }>,
  signal: AbortSignal = new AbortController().signal,
): RunContextOf<K> & { patches: RunPatch[] } {
  const task = store.create(newTask) as Extract<TaskRecord, { kind: K }>;
  const run = store.addRun({
    taskId: task.id,
    trigger: "schedule",
    dueAt: "2026-03-01T00:01:00.000Z",
    startedAt: "2026-03-01T00:01:00.000Z",
    endedAt: null,
    status: "running",
    sessionId: null,
    exitCode: null,
    logPath: null,
    summary: "",
    denials: [],
  });
  const patches: RunPatch[] = [];
  return { task, run, signal, patch: (p) => patches.push(p), patches };
}
