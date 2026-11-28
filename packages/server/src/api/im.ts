// IM 接入的 REST（设计见 docs/model/im.md §2、§3、§13）：渠道的增删改、状态、配对码，聊天的改绑与删除。
// 只做校验与翻译，业务在 im/ 与 store/；凭据永不出现在任何响应里，只回「已设置哪些键」。

import type { FastifyInstance, FastifyReply } from "fastify";
import type { ChannelStatus, ImGateway } from "../im/gateway.js";
import { ImGatewayError } from "../im/gateway.js";
import { ImPairingError } from "../im/pairing.js";
import { IM_PLATFORMS, parseCredentials } from "../im/platforms.js";
import type { GatewayWorkspaces } from "../im/ports.js";
import type { ImPlatform } from "../im/types.js";
import { isObject, str } from "../lib/validate.js";
import type { ImChannel, ImChat, ImStore } from "../store/im.js";
import { bad, notFound } from "./lib/reply.js";

const NAME_MAX = 64;

export interface ChatView {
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

export interface ChannelView {
  id: string;
  platform: ImPlatform;
  platformLabel: string;
  name: string;
  enabled: boolean;
  createdAt: string;
  status: ChannelStatus;
  /** 已设置的凭据键名；绝不返回值。 */
  credentialsSet: string[];
  chats: ChatView[];
}

export interface ImApiOptions {
  store: ImStore;
  gateway: Pick<
    ImGateway,
    "reload" | "statusOf" | "createPairing" | "dropChat"
  >;
  workspaces: Pick<GatewayWorkspaces, "get">;
}

const platformLabelOf = (platform: ImPlatform): string =>
  IM_PLATFORMS.find((p) => p.platform === platform)?.label ?? platform;

/** 请求体里的平台：只认清单里的那几个。 */
const platformOf = (v: unknown): ImPlatform | null => {
  const hit = IM_PLATFORMS.find((p) => p.platform === v);
  return hit ? hit.platform : null;
};

/** 业务错误 → 404 / 409；别的原样抛给 Fastify（记 500）。 */
function failure(reply: FastifyReply, err: unknown) {
  if (err instanceof ImGatewayError)
    return reply.code(404).send({ error: err.code, message: err.message });
  if (err instanceof ImPairingError)
    return reply.code(409).send({ error: err.code, message: err.message });
  throw err;
}

export function imApi(app: FastifyInstance, opts: ImApiOptions): void {
  const { store, gateway, workspaces } = opts;

  const chatView = (chat: ImChat): ChatView => ({
    id: chat.id,
    channelId: chat.channelId,
    peerId: chat.peerId,
    workspaceId: chat.workspaceId,
    workspaceName:
      chat.workspaceId === null
        ? null
        : (workspaces.get(chat.workspaceId)?.name ?? null),
    sessionId: chat.sessionId,
    lastInboundAt: chat.lastInboundAt,
    proactive: chat.proactive,
    createdAt: chat.createdAt,
  });

  const channelView = (channel: ImChannel): ChannelView => ({
    id: channel.id,
    platform: channel.platform,
    platformLabel: platformLabelOf(channel.platform),
    name: channel.name,
    enabled: channel.enabled,
    createdAt: channel.createdAt,
    status: gateway.statusOf(channel.id),
    credentialsSet: Object.keys(store.credentialsOf(channel.id) ?? {}),
    chats: store.listChats(channel.id).map(chatView),
  });

  // 未归档的存在的工作区
  const openWorkspace = (id: string) => {
    const w = workspaces.get(id);
    return w && !w.archived ? w : null;
  };

  app.get("/api/v1/im/platforms", async () => ({ platforms: IM_PLATFORMS }));

  app.get("/api/v1/im/channels", async () => ({
    channels: store.listChannels().map(channelView),
  }));

  app.post("/api/v1/im/channels", async (req, reply) => {
    const body = isObject(req.body) ? req.body : {};
    const platform = platformOf(body.platform);
    const name = str(body.name, NAME_MAX);
    const credentials =
      platform === null ? null : parseCredentials(platform, body.credentials);
    if (platform === null || name === null || credentials === null)
      return bad(reply);
    const channel = store.createChannel({ platform, name, credentials });
    // 新建的渠道按当前开关（默认开）起适配器；起不来只影响它的状态，不影响这次响应。
    await gateway.reload(channel.id);
    return reply.code(201).send(channelView(channel));
  });

  app.patch<{ Params: { id: string } }>(
    "/api/v1/im/channels/:id",
    async (req, reply) => {
      const body = isObject(req.body) ? req.body : {};
      const patch: {
        name?: string;
        enabled?: boolean;
        credentials?: Record<string, string>;
      } = {};
      if (body.name !== undefined) {
        const name = str(body.name, NAME_MAX);
        if (name === null) return bad(reply);
        patch.name = name;
      }
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") return bad(reply);
        patch.enabled = body.enabled;
      }
      // 凭据给了就整段重新校验并覆盖（加密后的内容不能部分更新）
      if (body.credentials !== undefined) {
        const cur = store.getChannel(req.params.id);
        if (!cur) return notFound(reply);
        const credentials = parseCredentials(cur.platform, body.credentials);
        if (credentials === null) return bad(reply);
        patch.credentials = credentials;
      }
      if (Object.keys(patch).length === 0) return bad(reply);
      const updated = store.updateChannel(req.params.id, patch);
      if (!updated) return notFound(reply);
      await gateway.reload(updated.id);
      return reply.send(channelView(updated));
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/v1/im/channels/:id",
    async (req, reply) => {
      if (!store.deleteChannel(req.params.id)) return notFound(reply);
      // 渠道没了，reload 只剩「停掉旧的」这一步
      await gateway.reload(req.params.id);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/im/channels/:id/pairing",
    async (req, reply) => {
      const body = isObject(req.body) ? req.body : {};
      const workspaceId = str(body.workspaceId, 64);
      if (workspaceId === null) return bad(reply);
      try {
        return reply.send(gateway.createPairing(req.params.id, workspaceId));
      } catch (err) {
        return failure(reply, err);
      }
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/v1/im/chats/:id",
    async (req, reply) => {
      const body = isObject(req.body) ? req.body : {};
      const workspaceId = str(body.workspaceId, 64);
      if (workspaceId === null) return bad(reply);
      const chat = store.getChatById(req.params.id);
      if (!chat) return notFound(reply);
      if (!openWorkspace(workspaceId)) return bad(reply);
      // 改绑工作区：旧会话指针一并清掉，连接件也随之释放
      const updated = store.setBinding(chat.id, {
        workspaceId,
        sessionId: null,
      });
      if (!updated) return notFound(reply);
      gateway.dropChat(chat.id);
      return reply.send(chatView(updated));
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/v1/im/chats/:id",
    async (req, reply) => {
      if (!store.deleteChat(req.params.id)) return notFound(reply);
      gateway.dropChat(req.params.id);
      return reply.code(204).send();
    },
  );
}
