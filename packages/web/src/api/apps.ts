import { enc, request } from "./http";
import type { TaskOrigin, TaskView } from "./tasks";

// 内部应用（docs/model/apps.md）：与服务端 apps/service.ts 的视图、api/apps.ts 一一对应。
// 创建只经 agent 的 app_register / app_create（要用户批准），这里没有创建。

export type AppKind = "static" | "dynamic";

export type ProcessPhase =
  | "stopped"
  | "starting"
  | "running"
  | "backoff"
  | "gave-up";

/** dynamic 应用此刻的运行状态；static 应用没有（run 为 null）。 */
export interface ProcessStatus {
  phase: ProcessPhase;
  pid: number | null;
  port: number | null;
  /** 连续失败次数。 */
  failures: number;
  /** 本次启动以来自动重启的次数。 */
  restarts: number;
  startedAt: string | null;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  nextRetryAt: string | null;
  /** 最近一次失败的原因（英文，服务端原句）；没有失败为 null。 */
  error: string | null;
}

/** 应用整体的阶段：构建、就绪与进程状态汇成一个（服务端 apps/status.ts）。 */
export type AppPhase =
  | "building"
  | "ready"
  | "missing"
  | "stopped"
  | "starting"
  | "healthy"
  | "unhealthy"
  | "backoff"
  | "gave-up";

/** none：清单没有 build；idle：有 build 但还没跑过。 */
export interface BuildInfo {
  state: "none" | "idle" | "building" | "ok" | "failed";
  at: string | null;
  error: string | null;
}

export interface HealthView {
  path: string | null;
  state: "unknown" | "ok" | "failing";
  checkedAt: string | null;
  error: string | null;
}

export interface AppStatus {
  phase: AppPhase;
  build: BuildInfo;
  /** 只有 dynamic 应用有。 */
  health: HealthView | null;
  /** dynamic 应用启动中或运行中时的入口（Server 本机回环地址）。 */
  entry: string | null;
  /** 清单或源码改了、还没应用（构建加重启）；只有单个应用的详情给。 */
  pending?: boolean;
}

export interface AppView {
  name: string;
  kind: AppKind;
  /** 转发端口段里分给它的端口；地址是「访问 Server 用的主机名:localPort」。 */
  localPort: number;
  /** dynamic 应用是否随 Server 启动；static 恒为 true。 */
  enabled: boolean;
  origin: TaskOrigin;
  createdAt: string;
  /** APP.md 前置信息里的描述。 */
  description: string;
  /** APP.md、app.yaml 或目录有问题时的一句话；没问题为 null。 */
  problem: string | null;
  listening: boolean;
  status: AppStatus;
  run: ProcessStatus | null;
}

/** 单个应用的详情：多了内容指纹（页面或数据变了它就变）、APP.md 全文与挂着的任务。 */
export interface AppDetail extends AppView {
  rev: string;
  readme: string;
  tasks: TaskView[];
}

export type CommitSource =
  | { kind: "agent"; session: string }
  | { kind: "user" }
  | { kind: "external" }
  | { kind: "restore" }
  | { kind: "undo" };

export interface AppCommit {
  sha: string;
  /** 毫秒 */
  ts: number;
  source: CommitSource;
  summary: string;
}

/** 删除时挂着的任务怎么办：一并删，或取消挂靠并暂停。 */
export type TaskFate = "delete" | "detach";

const APPS = "/api/v1/apps";
const one = (name: string) => `${APPS}/${enc(name)}`;

export const fetchApps = async (token: string | null) =>
  (await request<{ apps: AppView[] }>("GET", APPS, token)).apps;

export const fetchApp = (token: string | null, name: string) =>
  request<AppDetail>("GET", one(name), token);

/** 挂着任务而没说怎么处理时服务端回 409 `app_has_tasks`（带任务名）。 */
export const deleteApp = (
  token: string | null,
  name: string,
  tasks?: TaskFate,
) =>
  request(
    "DELETE",
    `${one(name)}${tasks === undefined ? "" : `?tasks=${tasks}`}`,
    token,
  );

export const fetchAppHistory = async (
  token: string | null,
  name: string,
  limit = 50,
) =>
  (
    await request<{ commits: AppCommit[] }>(
      "GET",
      `${one(name)}/history?limit=${limit}`,
      token,
    )
  ).commits;

/** 回退到某个提交（记成一次新提交）；与当前一样时返回的 sha 为 null。 */
export const restoreApp = (token: string | null, name: string, sha: string) =>
  request<{ sha: string | null }>("POST", `${one(name)}/restore`, token, {
    sha,
  });

/** 让界面新建的会话领到修改这个应用的授权（「用会话调整」）。 */
export const grantApp = (
  token: string | null,
  name: string,
  sessionId: string,
) => request("POST", `${one(name)}/grant`, token, { sessionId });

export const startApp = (token: string | null, name: string) =>
  request("POST", `${one(name)}/start`, token);

export const stopApp = (token: string | null, name: string) =>
  request("POST", `${one(name)}/stop`, token);

export const restartApp = (token: string | null, name: string) =>
  request("POST", `${one(name)}/restart`, token);

/** 日志的末尾：运行日志，或构建日志。 */
export const fetchAppLog = async (
  token: string | null,
  name: string,
  source: "run" | "build" = "run",
) =>
  (
    await request<{ text: string }>(
      "GET",
      `${one(name)}/log?source=${source}`,
      token,
    )
  ).text;
