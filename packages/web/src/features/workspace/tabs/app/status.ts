import type { AppPhase, AppView } from "../../../../api/apps";
import type { DotProps } from "../../../../ui";

export interface AppLook {
  text: string;
  tone: NonNullable<DotProps["tone"]>;
  motion?: DotProps["motion"];
}

const PHASE: Record<AppPhase, AppLook> = {
  building: { text: "构建中", tone: "warn", motion: "pulse" },
  ready: { text: "在线", tone: "live" },
  missing: { text: "还没有页面", tone: "idle" },
  stopped: { text: "已停止", tone: "idle" },
  starting: { text: "启动中", tone: "warn", motion: "pulse" },
  healthy: { text: "运行中", tone: "live", motion: "pulse" },
  unhealthy: { text: "健康检查失败", tone: "warn" },
  backoff: { text: "重启中", tone: "warn", motion: "pulse" },
  "gave-up": { text: "反复失败，已停止", tone: "danger" },
};

/** 应用页与应用标签共用的一枚状态：自述或清单有问题 > 没在监听 > 阶段（构建 / 就绪 / 进程 / 健康）。最近一次构建失败而旧版本还在时，在阶段后面注明。 */
export function appStatusOf(a: AppView): AppLook {
  if (a.problem) return { text: "有问题", tone: "danger" };
  if (!a.listening) return { text: "地址没有启用", tone: "danger" };
  const look = PHASE[a.status.phase];
  if (
    a.status.build.state === "failed" &&
    (a.status.phase === "ready" || a.status.phase === "healthy")
  )
    return { text: `${look.text}（最近构建失败）`, tone: "warn" };
  return look;
}
