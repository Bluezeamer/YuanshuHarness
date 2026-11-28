// IM 接入的渠道、配对与聊天（设计见 docs/model/im.md）。与服务端 packages/server/src/api/im.ts 对应；
// 凭据的值只出不进：响应里只有「已设置哪些键」。
import { call, enc, get } from "./http";

export type ImPlatform = "qq" | "dingtalk";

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

export interface ImChatView {
  id: string;
  channelId: string;
  peerId: string;
  workspaceId: string | null;
  workspaceName: string | null;
  sessionId: string | null;
  lastInboundAt: string | null;
  proactive: "ok" | "blocked";
  createdAt: string;
}

export interface ImChannelStatus {
  state: "stopped" | "starting" | "running" | "error";
  error?: string;
}

export interface ImChannelView {
  id: string;
  platform: ImPlatform;
  platformLabel: string;
  name: string;
  enabled: boolean;
  createdAt: string;
  status: ImChannelStatus;
  /** 已设置的凭据键名；绝不返回值 */
  credentialsSet: string[];
  chats: ImChatView[];
}

export interface ImChannelPatch {
  name?: string;
  enabled?: boolean;
  /** 给了就整段覆盖（所有字段都要填） */
  credentials?: Record<string, string>;
}

const channels = "/api/v1/im/channels";

export const listImPlatforms = (token: string | null) =>
  get(
    "/api/v1/im/platforms",
    token,
    (b: { platforms: ImPlatformInfo[] }) => b.platforms,
  );

export const listImChannels = (token: string | null) =>
  get(channels, token, (b: { channels: ImChannelView[] }) => b.channels);

export const createImChannel = (
  token: string | null,
  input: {
    platform: ImPlatform;
    name: string;
    credentials: Record<string, string>;
  },
) => call("POST", channels, token, input, (b: ImChannelView) => b);

export const patchImChannel = (
  token: string | null,
  id: string,
  patch: ImChannelPatch,
) =>
  call(
    "PATCH",
    `${channels}/${enc(id)}`,
    token,
    patch,
    (b: ImChannelView) => b,
  );

export const deleteImChannel = (token: string | null, id: string) =>
  call("DELETE", `${channels}/${enc(id)}`, token, undefined, () => undefined);

/** 为渠道生成一次性配对码（1 小时有效），配对成功的聊天绑定到这个工作区 */
export const createImPairing = (
  token: string | null,
  channelId: string,
  workspaceId: string,
) =>
  call(
    "POST",
    `${channels}/${enc(channelId)}/pairing`,
    token,
    { workspaceId },
    (b: { code: string; expiresAt: string }) => b,
  );

/** 改绑聊天的工作区（当前会话指针随之清掉） */
export const rebindImChat = (
  token: string | null,
  id: string,
  workspaceId: string,
) =>
  call(
    "PATCH",
    `/api/v1/im/chats/${enc(id)}`,
    token,
    { workspaceId },
    (b: ImChatView) => b,
  );

export const deleteImChat = (token: string | null, id: string) =>
  call(
    "DELETE",
    `/api/v1/im/chats/${enc(id)}`,
    token,
    undefined,
    () => undefined,
  );
