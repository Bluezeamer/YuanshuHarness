import { enc, request } from "./http";
import type { TaskOrigin, TaskView } from "./tasks";

// 内部应用（docs/model/apps.md）：与服务端 apps/service.ts 的视图、api/apps.ts 一一对应。
// 创建只经 agent 的 app_register / app_create（要用户批准）；这里能做的只有「从 git 仓库安装」与「从上游更新」（§8）。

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

/** 应用的来源（读自应用仓库的 origin）：branch 为 null = 固定在标签，没有更新。 */
export interface AppSource {
  url: string;
  branch: string | null;
  /** 短提交号 */
  commit: string;
  pinned: boolean;
}

/** 单个应用的详情：多了内容指纹（页面或数据变了它就变）、APP.md 全文与挂着的任务；来源与「更新停在冲突上」只有详情给。 */
export interface AppDetail extends AppView {
  rev: string;
  readme: string;
  tasks: TaskView[];
  /** 本机创建的应用为 null。 */
  source?: AppSource | null;
  merging?: boolean;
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

/** 要安装的来源：仓库地址（任何常见写法）加可选的分支或标签。 */
export interface SourceRequest {
  source: string;
  ref?: string;
}

/** 安装前给用户确认的内容：就是装好之后会执行的内容。 */
export interface InstallPreview {
  name: string;
  description: string;
  type: AppKind;
  build: string | null;
  start: string | null;
  cwd: string | null;
  env: { name: string; secret: boolean }[];
  health: string | null;
  source: { url: string; ref: string | null; commit: string };
  files: number;
  bytes: number;
}

export interface CommandChange {
  field: "build" | "start" | "cwd" | "env" | "health";
  from: string | null;
  to: string | null;
}

/** 上游的一个提交：标题是作者写的原句，不走本机的「来源前缀」约定。 */
export interface IncomingCommit {
  sha: string;
  /** 毫秒 */
  ts: number;
  subject: string;
}

/** 检查更新的结果；`to` 是上游此刻的提交号，确认更新时要原样带回。 */
export interface UpdateInfo {
  updatable: boolean;
  /** 不能更新的原因：本机创建的没有来源，固定在标签的没有更新。 */
  reason: "no_source" | "pinned" | null;
  upToDate: boolean;
  to: string | null;
  incoming: IncomingCommit[];
  /** 本地比上游多的提交数（你与 agent 在这台机器上的修改）。 */
  ahead: number;
  files: number;
  changes: CommandChange[];
  upstreamProblem: string | null;
  merging: boolean;
  conflicts: string[];
}

export type UpdateResult =
  | { status: "up_to_date" }
  | { status: "updated" }
  | { status: "conflict"; files: string[] };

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

/** 浅克隆来源并跑登记同一套检查，什么都不装；确认安装时带回 source.commit。 */
export const previewInstall = (token: string | null, req: SourceRequest) =>
  request<InstallPreview>("POST", `${APPS}/install/preview`, token, req);

/** 安装；commit 必须等于预览给出的提交号，来源期间动了服务端回 409 `source_changed`。 */
export const installApp = (
  token: string | null,
  req: SourceRequest & { commit: string },
) => request<AppView>("POST", `${APPS}/install`, token, req);

/** 取回上游并算出新提交、命令变化与冲突状态（会联网）。 */
export const checkUpdate = (token: string | null, name: string) =>
  request<UpdateInfo>("POST", `${one(name)}/update/check`, token, {});

/** 合并上游；to 是检查更新时给出的提交号。有冲突时合并停在半途，交给 agent。 */
export const updateApp = (token: string | null, name: string, to: string) =>
  request<UpdateResult>("POST", `${one(name)}/update`, token, { to });

/** 放弃停在冲突上的更新，回到合并之前。 */
export const abortUpdate = (token: string | null, name: string) =>
  request("POST", `${one(name)}/update/abort`, token, {});
