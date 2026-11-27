// app_register / app_create / app_delete / app_restart / app_install / app_update 在会话里的接线：
// 从池的 ExtensionHost 取应用与任务服务、审批、审计与位置解析（apps/tools.ts 不认识池）。

import type { AppToolsDeps } from "../apps/tools.js";
import { appGrant } from "../env/ys-map.js";
import type { ExtensionHost } from "./extensions.js";
import type { PromptSpec } from "./prompts.js";

export function appToolsDeps(
  host: ExtensionHost,
  id: string,
  ask: AppToolsDeps["ask"],
): AppToolsDeps {
  return {
    service: () => {
      const service = host.deps.apps?.();
      if (!service) throw new Error("The app service is not ready yet.");
      return service;
    },
    tasks: () => {
      const service = host.deps.tasks?.();
      if (!service) throw new Error("The task service is not ready yet.");
      return service;
    },
    ask: (spec: PromptSpec, signal?: AbortSignal) => ask(spec, signal),
    // 完全允许档或工具规则放行时不问
    auto: (tool) =>
      host.sessionTier(id) === "full" ||
      host.deps.toolRules?.effective(tool)?.inside === "allow",
    audit: (rec) =>
      host.deps.audit?.record({
        kind: "tool",
        actor: rec.ok ? "agent" : "user",
        summary: rec.summary,
        sessionId: id,
        detail: {
          op: rec.op,
          target: rec.summary,
          result: rec.ok ? "ok" : "denied",
        },
      }),
    sessionId: id,
    locate: (hostLabel, path) => host.addressBookOf(id).locate(hostLabel, path),
    grant: (name) => {
      host.entries.get(id)?.ysGrants.add(appGrant(name));
    },
    granted: (name) =>
      host.entries.get(id)?.ysGrants.has(appGrant(name)) ?? false,
  };
}
