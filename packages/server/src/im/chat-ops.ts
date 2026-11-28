// 聊天的语义侧（设计见 docs/model/im.md §5、§6、§7）：命令、当前会话的解析、连接件的增删、弹窗答复、
// 附件落盘与发消息。只依赖注入进来的窄接口，不认识平台与会话池的实现；串行与配对在 gateway.ts。

import type { SessionView } from "../session/library.js";
import { newSessionStart } from "../session/new-session.js";
import type { ImChat } from "../store/im.js";
import { type ParsedCommand, parseCommand } from "./commands.js";
import { ChatLink } from "./link.js";
import type { ImGatewayDeps } from "./ports.js";
import {
  chunkText,
  helpText,
  sessionListText,
  workspaceListText,
} from "./render.js";
import type {
  ImAdapter,
  ImInbound,
  ImInboundAttachment,
  ImSendResult,
} from "./types.js";

export interface ChatOpsDeps extends ImGatewayDeps {
  /** 聊天所在渠道的适配器（渠道没在运行返回 undefined）。 */
  adapterOf(channelId: string): ImAdapter | undefined;
}

/** /list 一次最多列这么多条，其余只给数量。 */
const LIST_MAX = 20;

const NO_WORKSPACE = "这个聊天还没有绑定工作区，用 /ws 选一个";
const OPEN_FAILED = "会话打开失败，稍后再试";
const STALE_CHOICE = "这个选择已经失效或已被处理";
const NO_PENDING = "现在没有待答的弹窗";
const VOICE_UNREADABLE = "没能把语音转成文字，请改发文字";

/** 语音转写的标记行：模型要知道这是机器转的，可能有错。 */
const voiceLine = (transcript: string): string =>
  `[voice message, speech-to-text by the platform, may contain errors] ${transcript}`;

/** 发给模型的文字：原来有字就保留，每条语音一行标记 + 转写。 */
function textWithVoice(
  text: string,
  attachments: ImInboundAttachment[],
): string {
  const lines = attachments.flatMap((att) =>
    att.voice === undefined ? [] : [voiceLine(att.voice.transcript)],
  );
  if (lines.length === 0) return text;
  return (text.trim() === "" ? lines : [text, ...lines]).join("\n");
}

/** 命令里的编号：去掉 `#` 与前导 0（`#0042` → `42`）。 */
const bareNo = (no: string): string =>
  no.replace(/^#/, "").replace(/^0+(?=\d)/, "");

/** 用户给的编号参数：同上去掉 `#` 与前导 0；不是纯数字就是 null。 */
const argNo = (args: string): string | null => {
  const raw = args.trim().replace(/^#/, "");
  return /^[0-9]+$/.test(raw) ? bareNo(raw) : null;
};

const reasonOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

interface LinkState {
  link: ChatLink;
  sessionId: string;
  channelId: string;
}

export class ChatOps {
  private readonly links = new Map<string, LinkState>();
  /** 每个聊天解析出来的当前会话（通知据此判断「是不是当前会话」）。 */
  private readonly current = new Map<string, string>();

  constructor(private readonly deps: ChatOpsDeps) {}

  /** 处理一条已通过配对校验的入站消息（命令 / 弹窗答复 / 普通消息）。 */
  async handle(chat: ImChat, m: ImInbound): Promise<void> {
    this.deps.store.touchInbound(chat.id);
    // 带附件的一律是普通消息（附件里的 `/new` 不是命令）
    const cmd = m.attachments.length === 0 ? parseCommand(m.text) : null;
    if (cmd) {
      await this.runCommand(chat, cmd, m.text);
      return;
    }
    const link = this.links.get(chat.id)?.link;
    if (link?.pending()) {
      const r = link.answer(m.text);
      if (r === "answered") return;
      if (r === "invalid") {
        await this.say(chat, "有一个待答的问题，请按提示作答");
        await link.reshow();
        return;
      }
    }
    await this.message(chat, m);
  }

  /** 按钮点击：交给这个聊天的连接件；对不上或没有连接件回一句就完。 */
  async action(chat: ImChat, value: string): Promise<void> {
    const link = this.links.get(chat.id)?.link;
    if (!link || link.answerAction(value) === "stale")
      await this.say(chat, STALE_CHOICE);
  }

  /** 给聊天发一行文字（网关的提示用）；结果记账、异常吞掉。 */
  async say(chat: ImChat, text: string): Promise<void> {
    const adapter = this.deps.adapterOf(chat.channelId);
    if (!adapter) {
      this.deps.log.info(`IM 渠道没在运行，丢弃一条回复：${chat.channelId}`);
      return;
    }
    try {
      for (const piece of chunkText(text, adapter.caps.maxText)) {
        const r = await adapter.send(chat.peerId, {
          kind: "text",
          text: piece,
        });
        this.record(chat, r);
      }
    } catch (err) {
      this.deps.log.warn("IM 发送失败", err);
    }
  }

  /** 渠道启动时：为有当前会话的聊天恢复连接件（失败只记日志）。 */
  async restore(chats: ImChat[]): Promise<void> {
    for (const chat of chats) {
      if (chat.sessionId === null) continue;
      try {
        const current = this.resolve(chat);
        if (!current) {
          this.deps.log.info(`IM 聊天 ${chat.id} 没有可连接的会话`);
          continue;
        }
        await this.linkFor(chat, current.id);
      } catch (err) {
        this.deps.log.warn("IM 恢复会话失败", err);
      }
    }
  }

  /** 释放某个聊天 / 某个渠道的连接件（聊天被删或被改绑后不再算连着会话）。 */
  drop(chatId: string): void {
    const state = this.links.get(chatId);
    if (state) {
      this.links.delete(chatId);
      state.link.dispose();
    }
    this.current.delete(chatId);
  }

  dropChannel(channelId: string): void {
    for (const [chatId, state] of [...this.links])
      if (state.channelId === channelId) this.drop(chatId);
  }

  /** 当前连着的会话 id（通知时判断「是不是当前会话」用）；没有返回 null。 */
  currentSessionOf(chatId: string): string | null {
    return this.current.get(chatId) ?? null;
  }

  dispose(): void {
    for (const chatId of [...this.links.keys()]) this.drop(chatId);
    this.current.clear();
  }

  // ---- 命令 ----

  private async runCommand(
    chat: ImChat,
    cmd: ParsedCommand,
    raw: string,
  ): Promise<void> {
    switch (cmd.name) {
      case "help":
        return this.say(chat, helpText());
      case "pair":
        // 真正的配对在网关里（还没有聊天记录的对端也要能收到回复）
        return this.say(chat, "这个聊天已经配对了；要改绑工作区用 /ws");
      case "new":
        return this.newSession(chat);
      case "list":
        return this.listSessions(chat);
      case "switch":
        return this.switchSession(chat, cmd.args);
      case "ws":
        return this.pickWorkspace(chat, cmd.args);
      case "stop":
        return this.stopRun(chat);
      case "approve":
      case "deny":
        return this.answerCommand(chat, raw);
    }
  }

  private async newSession(chat: ImChat): Promise<void> {
    const workspaceId = chat.workspaceId;
    if (workspaceId === null) return this.say(chat, NO_WORKSPACE);
    const id = await this.createSession(chat, workspaceId);
    if (!(await this.linkFor(chat, id))) return this.say(chat, OPEN_FAILED);
    const no = this.deps.library.get(id)?.no ?? null;
    await this.say(
      chat,
      no === null
        ? "已新建会话，直接发消息开始"
        : `已新建会话 ${bareNo(no)}，直接发消息开始`,
    );
  }

  private async listSessions(chat: ImChat): Promise<void> {
    const workspaceId = chat.workspaceId;
    if (workspaceId === null) return this.say(chat, NO_WORKSPACE);
    const current = this.resolve(chat);
    const all = this.activeOf(workspaceId);
    const shown = all.slice(0, LIST_MAX);
    const text = sessionListText(
      shown.map((v) => ({
        no: v.no,
        title: v.title,
        status: v.status,
        unreadResult: v.unreadResult,
        unreadError: v.unreadError,
        current: v.id === current?.id,
      })),
    );
    const rest = all.length - shown.length;
    await this.say(
      chat,
      rest > 0 ? `${text}\n…还有 ${rest} 个，用 /switch <编号> 直达` : text,
    );
  }

  private async switchSession(chat: ImChat, args: string): Promise<void> {
    const workspaceId = chat.workspaceId;
    if (workspaceId === null) return this.say(chat, NO_WORKSPACE);
    const no = argNo(args);
    if (no === null) return this.say(chat, "用法：/switch <编号>");
    const target = this.activeOf(workspaceId).find(
      (v) => v.no !== null && bareNo(v.no) === no,
    );
    if (!target) return this.say(chat, `没有编号为 ${no} 的会话，/list 看看`);
    if (this.resolve(chat)?.id === target.id)
      return this.say(chat, "已经在这个会话里了");
    this.bind(chat, target.id);
    // 新建的连接件会先用首个快照把待答弹窗展示出来，不用另发
    if (!(await this.linkFor(chat, target.id)))
      return this.say(chat, OPEN_FAILED);
    await this.say(chat, `已切换到「${target.title}」`);
  }

  private async pickWorkspace(chat: ImChat, args: string): Promise<void> {
    const all = this.deps.workspaces.list().filter((w) => !w.archived);
    const arg = args.trim();
    if (arg === "") {
      return this.say(
        chat,
        workspaceListText(
          all.map((w) => ({
            name: w.name,
            current: w.id === chat.workspaceId,
          })),
        ),
      );
    }
    const picked = /^[0-9]+$/.test(arg)
      ? all[Number(arg) - 1]
      : all.find((w) => w.name.toLowerCase() === arg.toLowerCase());
    if (!picked) return this.say(chat, "没有这个工作区，/ws 看看");
    this.deps.store.setBinding(chat.id, {
      workspaceId: picked.id,
      sessionId: null,
    });
    chat.workspaceId = picked.id;
    chat.sessionId = null;
    this.drop(chat.id);
    const current = this.resolve(chat);
    if (!current)
      return this.say(
        chat,
        `已切到工作区「${picked.name}」，这个工作区还没有会话，直接发消息就会新建一个`,
      );
    if (!(await this.linkFor(chat, current.id)))
      return this.say(chat, OPEN_FAILED);
    await this.say(
      chat,
      `已切到工作区「${picked.name}」，当前会话：「${current.title}」`,
    );
  }

  private async stopRun(chat: ImChat): Promise<void> {
    const link = this.links.get(chat.id)?.link;
    if (!link) return this.say(chat, "现在没有在运行的会话");
    await link.stop();
    await this.say(chat, "已请求停止");
  }

  /** `/approve` / `/deny 理由`：交给连接件按弹窗解析，结果走会话帧。 */
  private async answerCommand(chat: ImChat, raw: string): Promise<void> {
    const link = this.links.get(chat.id)?.link;
    if (!link) return this.say(chat, NO_PENDING);
    const r = link.answer(raw);
    if (r === "none") return this.say(chat, NO_PENDING);
    if (r === "invalid") {
      await this.say(chat, "这个弹窗不接受这样的答复");
      await link.reshow();
    }
  }

  // ---- 普通消息 ----

  private async message(chat: ImChat, m: ImInbound): Promise<void> {
    const workspaceId = chat.workspaceId;
    if (workspaceId === null) return this.say(chat, NO_WORKSPACE);
    // 空文本且没有附件不处理（不建会话、不回话）
    if (m.text.trim() === "" && m.attachments.length === 0) return;
    // 语音拿不到转写：回一句就完，不建会话、不落盘、不调模型
    if (
      m.attachments.some(
        (att) => att.voice !== undefined && att.voice.transcript.trim() === "",
      )
    )
      return this.say(chat, VOICE_UNREADABLE);
    const current = this.resolve(chat);
    const sessionId =
      current?.id ?? (await this.createSession(chat, workspaceId));
    const link = await this.linkFor(chat, sessionId);
    if (!link) return this.say(chat, OPEN_FAILED);
    // 任一附件失败就整体不发
    const paths: string[] = [];
    for (const att of m.attachments) {
      try {
        const stream = await att.open();
        paths.push(await this.deps.saveAttachment(sessionId, att.name, stream));
      } catch (err) {
        return this.say(chat, `附件「${att.name}」没能收下：${reasonOf(err)}`);
      }
    }
    try {
      await this.deps.pool.sendUserMessage(
        sessionId,
        textWithVoice(m.text, m.attachments),
        paths,
      );
    } catch (err) {
      await this.say(chat, reasonOf(err));
    }
  }

  // ---- 会话与连接件 ----

  /** 这个工作区里未归档的会话，按更新时间降序（library.list 已经排好）。 */
  private activeOf(workspaceId: string): SessionView[] {
    return this.deps.library
      .list()
      .filter((v) => v.workspaceId === workspaceId && v.lifecycle === "active");
  }

  /**
   * 当前会话：每次都重新校验，不信缓存。绑定会话仍有效且同工作区就用它；
   * 否则退到这个工作区最近更新的 active 会话；都没有返回 null。结果与库里的不同就写回。
   */
  private resolve(chat: ImChat): SessionView | null {
    const workspaceId = chat.workspaceId;
    if (workspaceId === null) {
      this.current.delete(chat.id);
      return null;
    }
    const bound =
      chat.sessionId === null ? null : this.deps.library.get(chat.sessionId);
    const pick =
      bound && bound.lifecycle === "active" && bound.workspaceId === workspaceId
        ? bound
        : (this.activeOf(workspaceId)[0] ?? null);
    this.bind(chat, pick?.id ?? null);
    return pick;
  }

  private bind(chat: ImChat, sessionId: string | null): void {
    if (sessionId !== chat.sessionId) {
      this.deps.store.setBinding(chat.id, { sessionId });
      chat.sessionId = sessionId;
    }
    if (sessionId === null) this.current.delete(chat.id);
    else this.current.set(chat.id, sessionId);
  }

  /** 按工作区默认值新建会话并设成当前（/new 与第一条消息共用）。 */
  private async createSession(
    chat: ImChat,
    workspaceId: string,
  ): Promise<string> {
    const start = newSessionStart(
      this.deps.pool,
      this.deps.workspaces.defaultsFor(workspaceId),
    );
    const created = await this.deps.pool.create({
      workspaceId,
      ...(start.promptPresetId === undefined
        ? {}
        : { promptPresetId: start.promptPresetId }),
      ...(start.modePresetIds === undefined
        ? {}
        : { modePresetIds: start.modePresetIds }),
      config: start.base,
    });
    this.bind(chat, created.id);
    return created.id;
  }

  /** 同会话的连接件复用，别的会话的先释放；打不开返回 null。 */
  private async linkFor(
    chat: ImChat,
    sessionId: string,
  ): Promise<ChatLink | null> {
    const existing = this.links.get(chat.id);
    if (existing?.sessionId === sessionId) return existing.link;
    if (existing) {
      // 只换连接件，不动「当前会话」的映射（调用方刚解析并写回过）
      this.links.delete(chat.id);
      existing.link.dispose();
    }
    const adapter = this.deps.adapterOf(chat.channelId);
    if (!adapter) return null;
    const entry = await this.deps.pool.acquire(sessionId);
    if (!entry) return null;
    const link = new ChatLink({
      adapter,
      peerId: chat.peerId,
      entry,
      onSendResult: (r) => this.record(chat, r),
      readFile: (ref) => this.deps.readFile(sessionId, ref),
      log: this.deps.log,
    });
    this.links.set(chat.id, { link, sessionId, channelId: chat.channelId });
    return link;
  }

  /** 主动消息状态记账：只有与库里记着的值不同才写（避免每条消息都写库）。 */
  private record(chat: ImChat, r: ImSendResult): void {
    if (chat.proactive === r) return;
    chat.proactive = r;
    this.deps.store.setProactive(chat.id, r);
  }
}
