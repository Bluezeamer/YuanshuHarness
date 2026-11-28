// 平台清单与适配器工厂的类型（设计见 docs/model/im.md §10、§13）：REST 与设置界面读这一份清单，
// 网关按渠道的平台取工厂造适配器。目前只有 QQ；钉钉等做的时候往清单里加。

import type { ImLog } from "./ports.js";
import type { ImAdapter, ImPlatform } from "./types.js";

export interface ImCredentialField {
  key: string;
  label: string;
  secret: boolean;
}

export interface ImPlatformInfo {
  platform: ImPlatform;
  label: string;
  credentialFields: ImCredentialField[];
}

/** 目前只有 QQ（适配器在 `qq/`，默认工厂表在 `im/adapters.ts`）。 */
export const IM_PLATFORMS: readonly ImPlatformInfo[] = [
  {
    platform: "qq",
    label: "QQ 机器人",
    credentialFields: [
      { key: "appId", label: "AppID", secret: false },
      { key: "appSecret", label: "AppSecret", secret: true },
    ],
  },
];

/** 适配器要知道自己的渠道 id 才能填 `ImInbound.channelId`。 */
export type ImAdapterFactory = (ctx: {
  channelId: string;
  credentials: Record<string, string>;
  log: ImLog;
}) => ImAdapter;

export type ImAdapterFactories = Partial<Record<ImPlatform, ImAdapterFactory>>;

/** 清单里的平台（不在清单里返回 null）。 */
const platformOf = (platform: ImPlatform): ImPlatformInfo | null =>
  IM_PLATFORMS.find((p) => p.platform === platform) ?? null;

/**
 * 按平台清单校验并整理凭据：缺字段 / 非字符串 / 空串返回 null；多余的键丢掉；值 trim。
 */
export function parseCredentials(
  platform: ImPlatform,
  raw: unknown,
): Record<string, string> | null {
  const info = platformOf(platform);
  if (!info) return null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const fields = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const f of info.credentialFields) {
    const v = fields[f.key];
    if (typeof v !== "string") return null;
    const trimmed = v.trim();
    if (trimmed === "") return null;
    out[f.key] = trimmed;
  }
  return out;
}
