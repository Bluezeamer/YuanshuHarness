// 内部应用的领域形状（docs/model/apps.md）：库里只有登记（名字、类型、转发端口、来源），
// 内容与声明在 ysHome 的 apps/<名>/ 里（APP.md 与 app.yaml 每次按文件重读，库里不另存一份）。
import type { TaskOrigin } from "../schedule/types.js";

export const APP_KINDS = ["static", "dynamic"] as const;
export type AppKind = (typeof APP_KINDS)[number];

/** 应用与任务同一种来源：用户在界面里做的，或某个会话里的 agent。 */
export type AppOrigin = TaskOrigin;

/** 汇成一个阶段（docs/model/apps.md §7）：界面与状态文件只翻译它，不自己推断。 */
export type AppPhase =
  | "building" // 正在构建（两种类型）
  | "ready" // static：可以访问
  | "missing" // static：还没有页面（<output>/index.html 不存在，且没在构建）
  | "stopped" // dynamic：没有运行（空壳 / 被停止 / 构建失败且没有旧版本在跑）
  | "starting" // dynamic：进程已起，等就绪
  | "healthy" // dynamic：就绪（监督器 phase=running）
  | "unhealthy" // dynamic：已就绪，之后周期探测连续失败（只改显示，不重启）
  | "backoff" // dynamic：崩溃 / 就绪失败后等待重试
  | "gave-up"; // dynamic：连续失败，不再重试

/** 最近一次构建：none = 清单没有 build；idle = 有 build 但还没跑过。 */
export interface BuildInfo {
  state: "none" | "idle" | "building" | "ok" | "failed";
  /** 上次成功构建的时间（ISO）；没成功过为 null。 */
  at: string | null;
  /** 失败的一句话原因（英文）；没失败为 null。 */
  error: string | null;
}

/** 运行中的周期探测结论（仅有 dynamic 的应用）。 */
export interface HealthView {
  path: string | null;
  state: "unknown" | "ok" | "failing";
  checkedAt: string | null;
  error: string | null;
}

export interface AppStatus {
  phase: AppPhase;
  build: BuildInfo;
  /** 仅 dynamic。 */
  health: HealthView | null;
  /** dynamic 在 starting / running 时：给 agent 的浏览器用的本地入口。 */
  entry: string | null;
  /** 仅详情与状态文件：清单 / 源码改了、还没应用。 */
  pending?: boolean;
}

/** apply 的结论：做成了、哪一步失败、还是等待预算用完还在进行。 */
export type ApplyVerdict =
  | { status: "ok"; phase: AppPhase; entry: string | null; built: boolean }
  | {
      status: "failed";
      stage: "manifest" | "build" | "start" | "output";
      error: string;
      logTail: string;
    }
  | { status: "unfinished"; stage: "build" | "start"; phase: AppPhase };

export interface AppRecord {
  name: string;
  kind: AppKind;
  /** 转发端口段里分给它的出口端口，重启后不变。 */
  localPort: number;
  /** dynamic 应用是否随 Server 启动；static 恒为 true。 */
  enabled: boolean;
  origin: AppOrigin;
  createdAt: string;
}
