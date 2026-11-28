// 网关依赖的窄接口（设计见 docs/model/im.md §10、§13）：网关只认这里的形状，不认识会话池 / 工作区服务 / 推送，
// 测试换成假的即可；真实对象在结构上满足它们（gateway.test.ts 开头的四个常量就是编译期检查）。

import type { Readable } from "node:stream";
import type { ListQuery, SessionView } from "../session/library.js";
import type { SessionPool } from "../session/pool.js"; // 仅 import type
import type { FeedEvent } from "../session/session-feed.js";
import type { ImChannel, ImStore } from "../store/im.js";
import type { ConfigBody } from "../store/session-configs.js";
import type { WorkspaceDefaults } from "../store/workspaces.js";
import type { FileRead, LinkEntry } from "./link.js";
import type { ImPairing } from "./pairing.js";
import type { FileRef } from "./render.js";
import type { ImAdapter } from "./types.js";

/** 会话池里网关用到的那一部分：打开会话、新建会话、发消息、查预设默认能力。 */
export interface GatewayPool {
  acquire(id: string): Promise<LinkEntry | null>;
  /** 可选字段为 undefined 时不传键（见 ChatOps 的 /new）。 */
  create(opts: {
    workspaceId: string;
    promptPresetId?: string;
    modePresetIds?: string[];
    config: ConfigBody;
  }): Promise<{ id: string }>;
  sendUserMessage(
    id: string,
    text: string,
    paths: readonly string[],
  ): Promise<void>;
  choosePresets: SessionPool["choosePresets"];
}

/** 会话库：列表已按 updatedAt 降序，且只含「列表里的」会话（子代理与定时任务会话不在内）。 */
export interface GatewayLibrary {
  list(query?: ListQuery): SessionView[];
  get(id: string): SessionView | null | undefined;
}

/** 工作区服务：网关只需要 id、名字、归档与新建会话的默认值。 */
export interface GatewayWorkspaces {
  list(): { id: string; name: string; archived: boolean }[];
  get(
    id: string,
  ): { id: string; name: string; archived: boolean } | null | undefined;
  defaultsFor(id: string): WorkspaceDefaults | null;
}

/** 列表级事件流（session/session-feed.ts 的 SessionFeed）。 */
export interface GatewayFeed {
  subscribe(fn: (e: FeedEvent) => void): () => void;
}

/** 日志（渠道生命周期、发送失败、连接错误）；凭据与消息正文不进日志。 */
export interface ImLog {
  info(message: string): void;
  warn(message: string, err?: unknown): void;
}

export interface ImGatewayDeps {
  store: ImStore;
  pairing: ImPairing;
  pool: GatewayPool;
  library: GatewayLibrary;
  workspaces: GatewayWorkspaces;
  feed: GatewayFeed;
  /** 把一个附件流落进会话所属工作区的附件区，返回相对路径（`./日期/…`）；失败抛带中文原因的 Error。 */
  saveAttachment(
    sessionId: string,
    name: string,
    data: Readable,
  ): Promise<string>;
  /** 读 `file:` 引用（按会话解析主机与路径）；读不到返回 null。 */
  readFile(sessionId: string, ref: FileRef): Promise<FileRead | null>;
  /** 平台适配器工厂：按渠道记录与解密后的凭据造一个；不认识的平台抛错（后续任务按平台注册）。 */
  createAdapter(
    channel: ImChannel,
    credentials: Record<string, string>,
  ): ImAdapter;
  log: ImLog;
}
