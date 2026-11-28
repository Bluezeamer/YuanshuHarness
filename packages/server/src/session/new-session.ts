import type { ConfigBody } from "../store/session-configs.js";
import type { WorkspaceDefaults } from "../store/workspaces.js";
import type { SessionPool } from "./pool.js";

// 新建会话那一刻的默认值：工作区默认配置稀疏覆盖全局默认，只在建会话时套用一次（workspace.md W3）。
// 抽出来给 REST 与 IM 的 /new 共用；路由只管类型校验，拼装在这里。
export interface NewSessionStart {
  promptPresetId: string | undefined;
  modePresetIds: string[] | undefined;
  base: ConfigBody;
}

export function newSessionStart(
  pool: Pick<SessionPool, "choosePresets">,
  workspaceDefaults: WorkspaceDefaults | null,
  over?: { promptPresetId?: string; modePresetIds?: string[] },
): NewSessionStart {
  const promptPresetId =
    over?.promptPresetId ?? workspaceDefaults?.agentPresetId;
  const modePresetIds = over?.modePresetIds ?? workspaceDefaults?.modePresetIds;
  // 预设默认值（能力）：面板可以覆盖，没给就按预设来；权限档位没覆盖就跟随全局。
  const presets = pool.choosePresets({
    agentPresetId: promptPresetId ?? null,
  });
  const base: ConfigBody = {
    model: workspaceDefaults?.model
      ? { mode: "explicit", ...workspaceDefaults.model }
      : { mode: "follow-default" },
    capabilities: presets?.capabilities ?? null,
    permissionTier: workspaceDefaults?.permissionTier ?? null,
  };
  return { promptPresetId, modePresetIds, base };
}
