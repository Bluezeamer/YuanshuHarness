// 仅测试使用：应用的构造器 + 带状态的假 fetch（模拟详情、历史、回退、授权与「挂着任务时删除要说怎么处理」）。
import { render } from "@testing-library/react";
import { vi } from "vitest";
import type {
  AppCommit,
  AppDetail,
  AppPhase,
  AppSource,
  AppStatus,
  AppView,
  InstallPreview,
  TaskFate,
  UpdateInfo,
  UpdateResult,
} from "../../../api/apps";
import type { TaskView } from "../../../api/tasks";
import { ToastHost } from "../../../ui";
import { type AppsActions, AppsActionsContext } from "../actions";
import { reply, scriptTask } from "../tasks/testkit";
import { AppsPage } from "./AppsPage";
import { createAppsStore } from "./store";

export { reply, scriptTask };

export const processStatus = (
  over: Partial<NonNullable<AppView["run"]>> = {},
): NonNullable<AppView["run"]> => ({
  phase: "running",
  pid: 4242,
  port: 40001,
  failures: 0,
  restarts: 0,
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  lastExit: null,
  nextRetryAt: null,
  error: null,
  ...over,
});

const PHASE_OF_RUN: Record<NonNullable<AppView["run"]>["phase"], AppPhase> = {
  running: "healthy",
  starting: "starting",
  backoff: "backoff",
  "gave-up": "gave-up",
  stopped: "stopped",
};

/** 与服务端汇总同一规则的最小版：static 在线，dynamic 按进程状态；要别的就在 over.status 里覆盖。 */
export const statusFor = (
  kind: AppView["kind"],
  run: AppView["run"],
  over: Partial<AppStatus> = {},
): AppStatus => ({
  phase: kind === "static" || run === null ? "ready" : PHASE_OF_RUN[run.phase],
  build: { state: "none", at: null, error: null },
  health: null,
  entry: null,
  ...over,
});

export const appView = (
  name: string,
  over: Partial<Omit<AppView, "status">> & { status?: Partial<AppStatus> } = {},
): AppView => {
  const { status, ...rest } = over;
  const kind = rest.kind ?? "static";
  const run = rest.run ?? null;
  return {
    name,
    kind,
    localPort: 24100,
    enabled: true,
    origin: { by: "user" },
    createdAt: new Date(Date.now() - 86_400_000).toISOString(),
    description: `${name} 的描述`,
    problem: null,
    listening: true,
    run,
    ...rest,
    status: statusFor(kind, run, status),
  };
};

export const commit = (
  sha: string,
  subject: Pick<AppCommit, "source" | "summary">,
  ago = 0,
): AppCommit => ({ sha, ts: Date.now() - ago, ...subject });

export interface Call {
  method: string;
  path: string;
  query: string;
  body: unknown;
}

export interface Seed {
  apps?: AppView[];
  /** 应用名 → APP.md 全文。 */
  readmes?: Record<string, string>;
  tasks?: Record<string, TaskView[]>;
  history?: Record<string, AppCommit[]>;
  /** 应用名 → 运行日志。 */
  logs?: Record<string, string>;
  /** 应用名 → 构建日志。 */
  buildLogs?: Record<string, string>;
  /** 应用名 → 来源（缺省 = 本机创建的，没有来源）。 */
  sources?: Record<string, AppSource>;
  /** 应用名 → 更新停在冲突上。 */
  merging?: Record<string, boolean>;
  /** 仓库地址 → 预览；没有的地址预览回 400。 */
  previews?: Record<string, InstallPreview>;
  /** 应用名 → 检查更新的结论（缺省 = 已是最新）。 */
  updates?: Record<string, UpdateInfo>;
  /** 应用名 → 更新的结果（缺省 updated）。 */
  updateResults?: Record<string, UpdateResult>;
}

export const preview = (
  over: Partial<InstallPreview> = {},
): InstallPreview => ({
  name: "news-board",
  description: "每天的新闻看板",
  type: "dynamic",
  build: "npm ci --omit=dev",
  start: "node server.js",
  cwd: null,
  env: [{ name: "NEWS_API_KEY", secret: true }],
  health: "/health",
  source: {
    url: "github.com/acme/news-board",
    ref: null,
    commit: "a".repeat(40),
  },
  files: 12,
  bytes: 48_000,
  ...over,
});

export const updateInfo = (over: Partial<UpdateInfo> = {}): UpdateInfo => ({
  updatable: true,
  reason: null,
  upToDate: false,
  to: "b".repeat(40),
  incoming: [
    {
      sha: "b".repeat(40),
      ts: Date.now() - 3_600_000,
      subject: "Add dark mode",
    },
    {
      sha: "c".repeat(40),
      ts: Date.now() - 7_200_000,
      subject: "Fix the feed",
    },
  ],
  ahead: 0,
  files: 3,
  changes: [],
  upstreamProblem: null,
  merging: false,
  conflicts: [],
  ...over,
});

/** 假服务端：删除时应用挂着任务而没带 tasks 参数，就回 409 app_has_tasks（与真服务端一致）。 */
export function fakeApi(seed: Seed = {}) {
  let apps = structuredClone(seed.apps ?? []);
  const calls: Call[] = [];

  const route = (
    method: string,
    path: string,
    query: string,
    body: { source?: string; commit?: string; to?: string } = {},
  ): Response => {
    if (method === "GET" && path === "/api/v1/apps")
      return reply(200, { apps });
    if (method === "POST" && path === "/api/v1/apps/install/preview") {
      const pre = seed.previews?.[body.source ?? ""];
      if (!pre)
        return reply(400, {
          error: "bad_source",
          message: "Not a git repository",
        });
      if (apps.some((a) => a.name === pre.name))
        return reply(409, { error: "app_exists" });
      return reply(200, pre);
    }
    if (method === "POST" && path === "/api/v1/apps/install") {
      const pre = seed.previews?.[body.source ?? ""];
      if (!pre || pre.source.commit !== body.commit)
        return reply(409, { error: "source_changed" });
      const added = appView(pre.name, {
        kind: pre.type,
        description: pre.description,
      });
      apps = [...apps, added];
      return reply(201, added);
    }
    const one = /^\/api\/v1\/apps\/([^/]+)(\/.*)?$/.exec(path);
    const name = one?.[1] ? decodeURIComponent(one[1]) : "";
    const cur = apps.find((a) => a.name === name);
    if (one && !cur) return reply(404, { error: "not_found" });
    if (!cur) return reply(404, { error: "not_found" });
    const rest = one?.[2];
    if (!rest && method === "GET")
      return reply(200, {
        ...cur,
        rev: "1-1",
        readme: seed.readmes?.[name] ?? "",
        tasks: seed.tasks?.[name] ?? [],
        source: seed.sources?.[name] ?? null,
        merging: seed.merging?.[name] ?? false,
      } satisfies AppDetail);
    if (rest === "/update/check" && method === "POST")
      return reply(
        200,
        seed.updates?.[name] ??
          updateInfo({ upToDate: true, to: null, incoming: [], files: 0 }),
      );
    if (rest === "/update" && method === "POST") {
      const info = seed.updates?.[name];
      if (!info || info.to !== body.to)
        return reply(409, { error: "source_changed" });
      return reply(200, seed.updateResults?.[name] ?? { status: "updated" });
    }
    if (rest === "/update/abort" && method === "POST") return reply(204);
    if (!rest && method === "DELETE") {
      const attached = seed.tasks?.[name] ?? [];
      const fate = new URLSearchParams(query).get("tasks") as TaskFate | null;
      if (attached.length > 0 && fate === null)
        return reply(409, {
          error: "app_has_tasks",
          message: "Tasks belong to this app",
          tasks: attached.map((t) => t.name),
        });
      apps = apps.filter((a) => a.name !== name);
      return reply(204);
    }
    if (rest === "/history" && method === "GET")
      return reply(200, { commits: seed.history?.[name] ?? [] });
    if (rest === "/restore" && method === "POST")
      return reply(200, { sha: "newsha0" });
    if (rest === "/grant" && method === "POST") return reply(204);
    if (rest === "/log" && method === "GET")
      return reply(200, {
        text:
          (new URLSearchParams(query).get("source") === "build"
            ? seed.buildLogs?.[name]
            : seed.logs?.[name]) ?? "",
      });
    if (
      (rest === "/start" || rest === "/stop" || rest === "/restart") &&
      method === "POST"
    )
      return cur.kind === "dynamic" || cur.status.build.state !== "none"
        ? reply(204)
        : reply(400, { error: "bad_request" });
    return reply(404, { error: "not_found" });
  };

  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const [path = "", query = ""] = String(input).split("?");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, query, body });
      return route(method, path, query, body);
    },
  );
  vi.stubGlobal("fetch", fetchMock);

  return {
    calls,
    apps: () => apps,
    /** 发给服务端的写请求（GET 不算）。 */
    writes: () => calls.filter((c) => c.method !== "GET"),
  };
}

export type FakeApi = ReturnType<typeof fakeApi>;

export const noActions = (over: Partial<AppsActions> = {}): AppsActions => ({
  openSession: vi.fn(),
  openRunSession: vi.fn(),
  adjustTask: vi.fn(async () => null),
  openApp: vi.fn(),
  adjustApp: vi.fn(async () => null),
  ...over,
});

export async function mount(
  seed: Seed = {},
  actions: AppsActions = noActions(),
) {
  const api = fakeApi(seed);
  render(
    <AppsActionsContext.Provider value={actions}>
      <AppsPage store={createAppsStore({ token: () => "t" })} />
      <ToastHost />
    </AppsActionsContext.Provider>,
  );
  await vi.waitFor(() => {
    if (document.querySelector('[role="status"]')) throw new Error("loading");
  });
  return { api, actions };
}
