import { uuidv7 } from "../id.js";
import type { ImPlatform } from "../im/types.js";
import type { Db } from "./db.js";
import { seal, unseal } from "./seal.js";

// IM 渠道与聊天（设计见 docs/model/im.md §2）：渠道是一个 bot 连接，凭据整段加密后落库，
// 视图类型里永远没有凭据；聊天是一个已配对的对端，绑着工作区与当前会话。
export interface ImChannel {
  id: string;
  platform: ImPlatform;
  name: string;
  enabled: boolean;
  createdAt: string;
}

export interface ImChat {
  id: string;
  channelId: string;
  peerId: string;
  workspaceId: string | null;
  sessionId: string | null;
  lastInboundAt: string | null;
  proactive: "ok" | "blocked";
  createdAt: string;
}

type ChannelRow = {
  id: string;
  platform: ImPlatform;
  name: string;
  enabled: number;
  created_at: string;
};

type ChatRow = {
  id: string;
  channel_id: string;
  peer_id: string;
  workspace_id: string | null;
  session_id: string | null;
  last_inbound_at: string | null;
  proactive: "ok" | "blocked";
  created_at: string;
};

const toChannel = (r: ChannelRow): ImChannel => ({
  id: r.id,
  platform: r.platform,
  name: r.name,
  enabled: r.enabled === 1,
  createdAt: r.created_at,
});

const toChat = (r: ChatRow): ImChat => ({
  id: r.id,
  channelId: r.channel_id,
  peerId: r.peer_id,
  workspaceId: r.workspace_id,
  sessionId: r.session_id,
  lastInboundAt: r.last_inbound_at,
  proactive: r.proactive,
  createdAt: r.created_at,
});

const CHANNEL_COLS = "id, platform, name, enabled, created_at";

export class ImStore {
  constructor(
    private readonly db: Db,
    private readonly masterKey: Buffer,
    private readonly now: () => number = Date.now,
  ) {}

  createChannel(input: {
    platform: ImPlatform;
    name: string;
    credentials: Record<string, string>;
  }): ImChannel {
    const id = uuidv7();
    this.db
      .prepare(
        `INSERT INTO im_channels (id, platform, name, enabled, credentials, created_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        input.platform,
        input.name,
        seal(this.masterKey, JSON.stringify(input.credentials)),
        new Date(this.now()).toISOString(),
      );
    return this.getChannel(id) as ImChannel;
  }

  /** 只改出现的键；凭据给了就整段覆盖（加密后的内容不能部分更新）。 */
  updateChannel(
    id: string,
    patch: {
      name?: string;
      enabled?: boolean;
      credentials?: Record<string, string>;
    },
  ): ImChannel | undefined {
    const cur = this.getChannel(id);
    if (!cur) return undefined;
    this.db
      .prepare("UPDATE im_channels SET name = ?, enabled = ? WHERE id = ?")
      .run(patch.name ?? cur.name, (patch.enabled ?? cur.enabled) ? 1 : 0, id);
    if (patch.credentials !== undefined)
      this.db
        .prepare("UPDATE im_channels SET credentials = ? WHERE id = ?")
        .run(seal(this.masterKey, JSON.stringify(patch.credentials)), id);
    return this.getChannel(id);
  }

  deleteChannel(id: string): boolean {
    return (
      this.db.prepare("DELETE FROM im_channels WHERE id = ?").run(id).changes >
      0
    );
  }

  listChannels(): ImChannel[] {
    return (
      this.db
        .prepare(
          `SELECT ${CHANNEL_COLS} FROM im_channels ORDER BY created_at, id`,
        )
        .all() as ChannelRow[]
    ).map(toChannel);
  }

  getChannel(id: string): ImChannel | undefined {
    const r = this.db
      .prepare(`SELECT ${CHANNEL_COLS} FROM im_channels WHERE id = ?`)
      .get(id) as ChannelRow | undefined;
    return r ? toChannel(r) : undefined;
  }

  /** 解密后的凭据；渠道不存在返回 undefined。 */
  credentialsOf(id: string): Record<string, string> | undefined {
    const r = this.db
      .prepare("SELECT credentials FROM im_channels WHERE id = ?")
      .get(id) as { credentials: Buffer } | undefined;
    return r
      ? (JSON.parse(unseal(this.masterKey, r.credentials)) as Record<
          string,
          string
        >)
      : undefined;
  }

  /** 配对：已有这个 (渠道, 对端) 就改绑工作区并清掉旧会话指针，否则新建。 */
  upsertChat(input: {
    channelId: string;
    peerId: string;
    workspaceId: string;
  }): ImChat {
    this.db
      .prepare(
        `INSERT INTO im_chats (id, channel_id, peer_id, workspace_id, session_id, last_inbound_at, proactive, created_at)
         VALUES (?, ?, ?, ?, NULL, NULL, 'ok', ?)
         ON CONFLICT(channel_id, peer_id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           session_id = NULL`,
      )
      .run(
        uuidv7(),
        input.channelId,
        input.peerId,
        input.workspaceId,
        new Date(this.now()).toISOString(),
      );
    return this.getChat(input.channelId, input.peerId) as ImChat;
  }

  getChat(channelId: string, peerId: string): ImChat | undefined {
    const r = this.db
      .prepare("SELECT * FROM im_chats WHERE channel_id = ? AND peer_id = ?")
      .get(channelId, peerId) as ChatRow | undefined;
    return r ? toChat(r) : undefined;
  }

  getChatById(id: string): ImChat | undefined {
    const r = this.db.prepare("SELECT * FROM im_chats WHERE id = ?").get(id) as
      | ChatRow
      | undefined;
    return r ? toChat(r) : undefined;
  }

  listChats(channelId?: string): ImChat[] {
    const rows =
      channelId === undefined
        ? (this.db
            .prepare("SELECT * FROM im_chats ORDER BY created_at, id")
            .all() as ChatRow[])
        : (this.db
            .prepare(
              "SELECT * FROM im_chats WHERE channel_id = ? ORDER BY created_at, id",
            )
            .all(channelId) as ChatRow[]);
    return rows.map(toChat);
  }

  chatsOfWorkspace(workspaceId: string): ImChat[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM im_chats WHERE workspace_id = ? ORDER BY created_at, id",
        )
        .all(workspaceId) as ChatRow[]
    ).map(toChat);
  }

  /** 只改出现的键；工作区或会话可以置空（null）。 */
  setBinding(
    chatId: string,
    b: { workspaceId?: string | null; sessionId?: string | null },
  ): ImChat | undefined {
    const cur = this.getChatById(chatId);
    if (!cur) return undefined;
    const sets: string[] = [];
    const values: (string | null)[] = [];
    if (b.workspaceId !== undefined) {
      sets.push("workspace_id = ?");
      values.push(b.workspaceId);
    }
    if (b.sessionId !== undefined) {
      sets.push("session_id = ?");
      values.push(b.sessionId);
    }
    if (sets.length === 0) return cur;
    this.db
      .prepare(`UPDATE im_chats SET ${sets.join(", ")} WHERE id = ?`)
      .run(...values, chatId);
    return this.getChatById(chatId);
  }

  touchInbound(chatId: string): void {
    this.db
      .prepare("UPDATE im_chats SET last_inbound_at = ? WHERE id = ?")
      .run(new Date(this.now()).toISOString(), chatId);
  }

  setProactive(chatId: string, state: "ok" | "blocked"): void {
    this.db
      .prepare("UPDATE im_chats SET proactive = ? WHERE id = ?")
      .run(state, chatId);
  }

  deleteChat(id: string): boolean {
    return (
      this.db.prepare("DELETE FROM im_chats WHERE id = ?").run(id).changes > 0
    );
  }
}
