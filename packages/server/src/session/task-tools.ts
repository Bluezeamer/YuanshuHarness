// task_* 工具在会话里的接线：从池的 ExtensionHost 取会话快照、审批、审计与主机命名（schedule/tools.ts 不认识池）。
import { SERVER_HOST_ID } from "../env/host-id.js";
import type { TaskToolsDeps } from "../schedule/tools.js";
import { LOCAL_ENV_ID } from "../store/environments.js";
import { isVirtualEnv } from "./address.js";
import type { ExtensionHost } from "./extensions.js";
import type { PromptSpec } from "./prompts.js";

export function taskToolsDeps(
  host: ExtensionHost,
  id: string,
  ask: TaskToolsDeps["ask"],
): TaskToolsDeps {
  const hostLabel = (envId: string) =>
    envId === LOCAL_ENV_ID
      ? SERVER_HOST_ID
      : (host.connectionName(envId) ?? envId);
  return {
    service: () => {
      const service = host.deps.tasks?.();
      if (!service) throw new Error("The task service is not ready yet.");
      return service;
    },
    ask: (spec: PromptSpec, signal?: AbortSignal) => ask(spec, signal),
    // 完全允许档或工具规则放行时不问；其余每次问（任务的修改不做会话级授权）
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
    caller: () => {
      const entry = host.entries.get(id);
      const config = host.deps.configs?.stored(id);
      return {
        sessionId: id,
        workspaceId: host.workspaceIdOf(id),
        config: config
          ? {
              model: config.model,
              capabilities: config.capabilities,
              permissionTier: config.permissionTier,
            }
          : null,
        promptPresetId: entry?.info.promptPresetId ?? null,
        modePresetIds: entry?.info.modePresetIds ?? [],
      };
    },
    // 任务脚本跑在 Server 本机（`server`）或会话里看得到的连接上；虚拟主机不是能跑命令的地方
    resolveHost: (label) => {
      if (label === SERVER_HOST_ID) return LOCAL_ENV_ID;
      const hosts = host
        .addressBookOf(id)
        .hosts()
        .filter((h) => !isVirtualEnv(h.envId));
      const hit = hosts.find((h) => h.label === label);
      if (hit) return hit.envId;
      throw new Error(
        `Unknown host "${label}". Use ${[SERVER_HOST_ID, ...hosts.map((h) => h.label)].map((l) => `"${l}"`).join(", ")}.`,
      );
    },
    names: {
      host: hostLabel,
      session: (sid) => (sid === id ? "本会话" : sid),
    },
  };
}
