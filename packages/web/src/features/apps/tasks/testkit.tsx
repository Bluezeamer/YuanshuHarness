// 仅测试使用：定时任务的构造器 + 带状态的假 fetch（模拟服务端的重名与暂停语义）。
import { render } from "@testing-library/react";
import { vi } from "vitest";
import type { NewTask, TaskPatch, TaskRun, TaskView } from "../../../api/tasks";
import { ToastHost } from "../../../ui";
import { LeaveGuardProvider } from "../../settings/frame/leave";
import { createTasksStore, type TasksStore } from "./store";
import { TasksPage } from "./TasksPage";

export const reply = (status: number, body: unknown = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status });

export const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let seq = 0;
const base = (name: string) => ({
  id: `t${++seq}`,
  name,
  description: "",
  schedule: { cron: "0 8 * * *", timezone: "Asia/Shanghai" },
  enabled: true,
  pausedReason: null,
  app: null,
  notify: "failure" as const,
  catchUp: "none" as const,
  nextAt: new Date(Date.now() + 3_600_000).toISOString(),
  lastRunAt: null,
  failures: 0,
  origin: { by: "user" as const },
  workspaceId: null,
  createdAt: ago(86_400_000),
  updatedAt: ago(86_400_000),
  scheduleText: "每天 08:00",
  upcoming: [new Date(Date.now() + 3_600_000).toISOString()],
  running: false,
  lastRun: null,
});

export const scriptTask = (
  name: string,
  over: Partial<TaskView> = {},
): TaskView =>
  ({
    ...base(name),
    kind: "script",
    spec: {
      host: "local",
      command: "echo hi",
      args: [],
      env: [],
      cwd: null,
      timeoutSec: 600,
      deliver: null,
    },
    ...over,
  }) as TaskView;

export const sessionTask = (
  name: string,
  over: Partial<TaskView> = {},
): TaskView =>
  ({
    ...base(name),
    kind: "session",
    workspaceId: "w1",
    spec: {
      prompt: "总结今天的科技新闻",
      config: {
        model: { mode: "follow-default" },
        capabilities: null,
        permissionTier: "auto",
      },
      promptPresetId: null,
      modePresetIds: [],
      maxMinutes: 30,
    },
    ...over,
  }) as TaskView;

export const wakeTask = (
  name: string,
  over: Partial<TaskView> = {},
): TaskView =>
  ({
    ...base(name),
    kind: "wake",
    spec: { targetSessionId: "s1", prompt: "看看构建好了没有" },
    ...over,
  }) as TaskView;

export const run = (id: string, over: Partial<TaskRun> = {}): TaskRun => ({
  id,
  taskId: "t1",
  trigger: "schedule",
  dueAt: ago(3_600_000),
  startedAt: ago(3_600_000),
  endedAt: ago(3_595_000),
  status: "succeeded",
  sessionId: null,
  exitCode: null,
  logPath: null,
  summary: "",
  denials: [],
  ...over,
});

export const lastRunOf = (r: TaskRun): TaskView["lastRun"] => ({
  id: r.id,
  status: r.status,
  trigger: r.trigger,
  startedAt: r.startedAt,
  endedAt: r.endedAt,
  denials: r.denials.length,
});

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

export interface Seed {
  tasks?: TaskView[];
  runs?: Record<string, TaskRun[]>;
  logs?: Record<string, string>;
  /** 已登记的应用名（任务可以挂靠）。 */
  apps?: string[];
  /** 普通会话列表（脚本任务的输出可以交付到它们）。 */
  sessions?: {
    id: string;
    title: string;
    no: string | null;
    updatedAt: string;
  }[];
}

/** 假服务端：任务 CRUD、立即运行、运行记录与日志、工作区与连接。名称唯一不分大小写。 */
export function fakeApi(seed: Seed = {}) {
  let tasks = structuredClone(seed.tasks ?? []);
  const runs: Record<string, TaskRun[]> = structuredClone(seed.runs ?? {});
  const calls: Call[] = [];
  let next = 100;

  const route = (method: string, path: string, body: unknown): Response => {
    if (method === "GET" && path === "/api/v1/workspaces")
      return reply(200, {
        workspaces: [
          { id: "w1", name: "元枢", archived: false },
          { id: "w2", name: "官网", archived: false },
        ],
      });
    if (method === "GET" && path === "/api/v1/connections")
      return reply(200, {
        server: { host: "server", environmentId: "local", label: "server" },
        connections: [{ id: "gpu", label: "GPU 训练机" }],
      });
    if (method === "GET" && path === "/api/v1/sessions")
      return reply(200, {
        sessions: (seed.sessions ?? []).map((s) => ({
          createdAt: s.updatedAt,
          running: false,
          ...s,
        })),
      });
    if (method === "GET" && path === "/api/v1/apps")
      return reply(200, { apps: (seed.apps ?? []).map((name) => ({ name })) });
    if (method === "GET" && path === "/api/v1/tasks")
      return reply(200, { tasks });
    if (method === "POST" && path === "/api/v1/tasks") {
      const b = body as NewTask;
      if (tasks.some((t) => t.name.toLowerCase() === b.name.toLowerCase()))
        return reply(409, { error: "name_exists", message: "exists" });
      const t = {
        ...base(b.name),
        id: `t${next++}`,
        ...b,
        scheduleText: "每天 08:00",
      } as TaskView;
      tasks = [...tasks, t];
      return reply(201, t);
    }
    const one = /^\/api\/v1\/tasks\/([^/]+)(\/.*)?$/.exec(path);
    const cur = tasks.find((t) => t.id === one?.[1]);
    if (one && !cur) return reply(404, { error: "not_found" });
    if (cur && !one?.[2]) {
      if (method === "PATCH") {
        const p = body as TaskPatch;
        if (
          p.name !== undefined &&
          tasks.some(
            (t) =>
              t.id !== cur.id && t.name.toLowerCase() === p.name?.toLowerCase(),
          )
        )
          return reply(409, { error: "name_exists", message: "exists" });
        const merged = { ...cur, ...p } as TaskView;
        if (p.enabled === false) merged.pausedReason = "user";
        if (p.enabled === true) merged.pausedReason = null;
        tasks = tasks.map((t) => (t.id === cur.id ? merged : t));
        return reply(200, merged);
      }
      if (method === "DELETE") {
        tasks = tasks.filter((t) => t.id !== cur.id);
        return reply(204);
      }
    }
    if (cur && one?.[2] === "/run" && method === "POST") {
      const r = run(`r${next++}`, {
        taskId: cur.id,
        trigger: "manual",
        status: "running",
        endedAt: null,
      });
      runs[cur.id] = [r, ...(runs[cur.id] ?? [])];
      tasks = tasks.map((t) =>
        t.id === cur.id ? { ...t, running: true, lastRun: lastRunOf(r) } : t,
      );
      return reply(201, r);
    }
    if (cur && one?.[2] === "/runs" && method === "GET")
      return reply(200, { runs: runs[cur.id] ?? [] });
    const log = /^\/runs\/([^/]+)\/log$/.exec(one?.[2] ?? "");
    if (cur && log?.[1] && method === "GET")
      return reply(200, { text: seed.logs?.[log[1]] ?? "" });
    return reply(404, { error: "not_found" });
  };

  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = String(input).split("?")[0] ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      return route(method, path, body);
    },
  );
  vi.stubGlobal("fetch", fetchMock);

  return {
    calls,
    tasks: () => tasks,
    /** 发给服务端的写请求（GET 不算）。 */
    writes: () => calls.filter((c) => c.method !== "GET"),
  };
}

export type FakeApi = ReturnType<typeof fakeApi>;

export async function mount(seed: Seed = {}, store?: TasksStore) {
  const api = fakeApi(seed);
  render(
    <LeaveGuardProvider>
      <TasksPage store={store ?? createTasksStore({ token: () => "t" })} />
      <ToastHost />
    </LeaveGuardProvider>,
  );
  await vi.waitFor(() => {
    if (document.querySelector('[role="status"]')) throw new Error("loading");
  });
  return api;
}
