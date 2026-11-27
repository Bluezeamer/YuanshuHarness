// 状态汇总的唯一落点（docs/model/apps.md §7）：构建、进程、健康在这里汇成一个阶段。
// 纯函数：不读文件、不碰进程，调用方把已经知道的事实给进来。
import type { HealthInfo } from "./health.js";
import type { ProcessStatus } from "./process.js";
import type { AppStatus, BuildInfo, HealthView } from "./types.js";

export interface StatusInput {
  type: "static" | "dynamic";
  enabled: boolean;
  /** 已经按 none/idle/building/ok/failed 给好。 */
  build: BuildInfo;
  /** static：`<output>/index.html` 在不在。 */
  pageReady: boolean;
  /** dynamic 的进程状态；没有进程层或 static 为 null。 */
  run: ProcessStatus | null;
  /** dynamic 的健康探测：path 取自清单，info 是最近一次结论（没探到为 null）。 */
  health: { path: string | null; info: HealthInfo | null } | null;
  pending: boolean;
}

/** 进程阶段 → 应用阶段（构建之外的 dynamic 情形）。 */
function phaseOfRun(
  run: ProcessStatus | null,
  health: StatusInput["health"],
): AppStatus["phase"] {
  if (run === null) return "stopped";
  switch (run.phase) {
    case "running":
      return health?.info?.state === "failing" ? "unhealthy" : "healthy";
    case "starting":
    case "backoff":
    case "gave-up":
      return run.phase;
    case "stopped":
      return "stopped";
  }
}

export function appStatusOf(i: StatusInput): AppStatus {
  // 构建中永远是 building：两种类型都等它结束
  const phase: AppStatus["phase"] =
    i.build.state === "building"
      ? "building"
      : i.type === "static"
        ? i.pageReady
          ? "ready"
          : "missing"
        : phaseOfRun(i.run, i.health);

  const port = i.run?.port ?? null;
  const entry =
    i.type === "dynamic" &&
    (phase === "starting" || phase === "healthy" || phase === "unhealthy") &&
    port !== null
      ? `http://127.0.0.1:${port}`
      : null;

  return {
    phase,
    build: { ...i.build },
    health: i.type === "dynamic" ? healthViewOf(i.health) : null,
    entry,
    ...(i.pending ? { pending: true } : {}),
  };
}

/** 健康字段：没有记录就是 unknown（还没探到）。 */
function healthViewOf(health: StatusInput["health"]): HealthView {
  const info = health?.info ?? null;
  return {
    path: health?.path ?? null,
    state: info?.state ?? "unknown",
    checkedAt: info?.checkedAt ?? null,
    error: info?.error ?? null,
  };
}
