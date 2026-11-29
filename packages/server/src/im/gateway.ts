// IM 网关的传输侧（设计见 docs/model/im.md §3、§4、§8）：渠道的启停与重载、入站的去重与配对、
// 同一聊天的串行队列、按钮点击、其他会话的动静与定时任务结果的一行提示。
// 聊天语义（命令、当前会话、弹窗、附件）在 chat-ops.ts；这里只管把它们接上适配器与会话库。

import { taskPushBody, taskPushKind } from "../push/task.js";
import { DELIVER_MAX } from "../schedule/deliver.js";
import type { TaskRecord, TaskRun } from "../schedule/types.js";
import type { SessionView } from "../session/library.js";
import type { FeedEvent } from "../session/session-feed.js";
import type { ImChannel, ImChat } from "../store/im.js";
import { ChatOps } from "./chat-ops.js";
import { parseCommand } from "./commands.js";
import type { ImGatewayDeps } from "./ports.js";
import { noticeLine, taskNoticeLine } from "./render.js";
import type { ImAction, ImAdapter, ImInbound } from "./types.js";

/** 去重表的上限：平台会重复推送，窗口只需覆盖重推的时段。 */
const SEEN_MAX = 1000;

export interface ChannelStatus {
  state: "stopped" | "starting" | "running" | "error";
  error?: string;
}

export class ImGatewayError extends Error {
  constructor(
    readonly code: "not_found",
    message: string,
  ) {
    super(message);
  }
}

const reasonOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** 其他会话的动静：等你处理 → blocked，出错 → error，有新结果 → done，都不满足（含已归档）就不提示。 */
const noticeKindOf = (v: SessionView): "blocked" | "done" | "error" | null =>
  v.lifecycle !== "active"
    ? null
    : v.status === "blocked"
      ? "blocked"
      : v.unreadError
        ? "error"
        : v.unreadResult
          ? "done"
          : null;

export class ImGateway {
  private readonly chatOps: ChatOps;
  /** 在跑的渠道：id → 适配器。 */
  private readonly channels = new Map<string, ImAdapter>();
  private readonly status = new Map<string, ChannelStatus>();
  /** 入站去重：`渠道\\0消息id`，插入顺序就是清理顺序。 */
  private readonly seen = new Set<string>();
  /** 每个聊天的串行队列；队列空了就删掉条目。 */
  private readonly queues = new Map<string, Promise<void>>();
  /** 会话 → 它最近一次的动静 kind（只记有动静的）：kind 变了才提示，启动前就有的标记不算新动静。 */
  private readonly kinds = new Map<string, "blocked" | "done" | "error">();
  private feedUnsub: (() => void) | null = null;
  private stopped = false;

  constructor(private readonly deps: ImGatewayDeps) {
    this.chatOps = new ChatOps({
      ...deps,
      adapterOf: (channelId) => this.channels.get(channelId),
    });
  }

  /** 启动全部 enabled 的渠道，并订阅 feed。 */
  async start(): Promise<void> {
    if (this.feedUnsub) return;
    this.stopped = false;
    this.feedUnsub = this.deps.feed.subscribe((e) => this.onFeed(e));
    for (const v of this.deps.library.list()) {
      const kind = noticeKindOf(v);
      if (kind !== null) this.kinds.set(v.id, kind);
    }
    const channels = this.deps.store.listChannels().filter((c) => c.enabled);
    await Promise.all(channels.map((c) => this.startChannel(c)));
  }

  /** 停掉所有适配器与连接件，退订 feed；之后收到的入站一律丢。 */
  async stop(): Promise<void> {
    this.stopped = true;
    this.feedUnsub?.();
    this.feedUnsub = null;
    await Promise.all(
      [...this.channels.keys()].map((id) => this.stopChannel(id)),
    );
    this.chatOps.dispose();
    this.status.clear();
    this.kinds.clear();
  }

  /** 渠道新增 / 修改 / 开关之后调：停掉旧的（连带它的连接件），还在且 enabled 就按最新凭据重新起。 */
  async reload(channelId: string): Promise<void> {
    await this.stopChannel(channelId);
    const channel = this.deps.store.getChannel(channelId);
    if (channel?.enabled) await this.startChannel(channel);
  }

  statusOf(channelId: string): ChannelStatus {
    return this.status.get(channelId) ?? { state: "stopped" };
  }

  /** 为渠道生成配对码，绑定到工作区；渠道或工作区不存在抛 not_found。 */
  createPairing(
    channelId: string,
    workspaceId: string,
  ): { code: string; expiresAt: string } {
    if (!this.deps.store.getChannel(channelId))
      throw new ImGatewayError("not_found", "渠道不存在");
    if (!this.deps.workspaces.get(workspaceId))
      throw new ImGatewayError("not_found", "工作区不存在");
    // 待用码已满时 ImPairingError 原样抛出
    return this.deps.pairing.create(channelId, workspaceId);
  }

  /** 聊天被删 / 被改绑之后调，释放它的连接件。 */
  dropChat(chatId: string): void {
    this.chatOps.drop(chatId);
  }

  /** 定时任务跑完：按任务自己的 notify 决定发不发，只发绑定了任务所属工作区的聊天。 */
  taskRan(task: TaskRecord, run: TaskRun): void {
    const kind = taskPushKind(task, run);
    if (!kind) return;
    const workspaceId = task.workspaceId;
    if (workspaceId === null) return;
    const body = taskPushBody(task, run, DELIVER_MAX);
    for (const chat of this.deps.store.chatsOfWorkspace(workspaceId))
      void this.chatOps.say(chat, taskNoticeLine(kind, task.name, body));
  }

  // ---- 渠道 ----

  private async startChannel(channel: ImChannel): Promise<void> {
    this.status.set(channel.id, { state: "starting" });
    let adapter: ImAdapter;
    try {
      const credentials = this.deps.store.credentialsOf(channel.id) ?? {};
      adapter = this.deps.createAdapter(channel, credentials);
    } catch (err) {
      this.fail(channel.id, err);
      return;
    }
    // 先登记再接：start 里就可能来消息，那时 adapterOf 要能取到它。
    this.channels.set(channel.id, adapter);
    try {
      await adapter.start({
        message: (m) => this.onMessage(m),
        action: (a) => this.onAction(a),
      });
    } catch (err) {
      this.channels.delete(channel.id);
      this.fail(channel.id, err);
      return;
    }
    this.status.set(channel.id, { state: "running" });
    await this.chatOps.restore(this.deps.store.listChats(channel.id));
  }

  private async stopChannel(channelId: string): Promise<void> {
    const adapter = this.channels.get(channelId);
    this.channels.delete(channelId);
    this.status.delete(channelId);
    this.chatOps.dropChannel(channelId);
    if (!adapter) return;
    try {
      await adapter.stop();
    } catch (err) {
      this.deps.log.warn("IM 适配器停止失败", err);
    }
  }

  /** 一个渠道坏了不影响别的：记状态与日志，不抛。 */
  private fail(channelId: string, err: unknown): void {
    this.status.set(channelId, { state: "error", error: reasonOf(err) });
    this.deps.log.warn(`IM 渠道启动失败：${channelId}`, err);
  }

  // ---- 入站 ----

  private onMessage(m: ImInbound): void {
    if (this.stopped) return;
    if (!this.firstSeen(m.channelId, m.msgId)) return;
    const chat = this.deps.store.getChat(m.channelId, m.peerId);
    // 命令一律带附件也算普通消息：/pair 例外，它本来就只看文字
    const cmd = parseCommand(m.text);
    if (cmd?.name === "pair") {
      void this.pair(m, cmd.args).catch((err) =>
        this.deps.log.warn("IM 配对失败", err),
      );
      return;
    }
    if (!chat) {
      // 没配对的对端：不回、不进会话池，日志只留渠道与对端 id 的短摘要
      this.deps.log.info(
        `IM 忽略未配对的对端：${m.channelId} / ${m.peerId.slice(0, 8)}`,
      );
      return;
    }
    this.enqueue(chat.id, async () => {
      const fresh = this.deps.store.getChatById(chat.id);
      if (!fresh) return;
      try {
        await this.chatOps.handle(fresh, m);
      } catch (err) {
        this.deps.log.warn("IM 处理消息失败", err);
        try {
          await this.chatOps.say(fresh, "处理消息时出错了，稍后再试");
        } catch (replyErr) {
          this.deps.log.warn("IM 出错提示发送失败", replyErr);
        }
      }
    });
  }

  /** `/pair <码>`：唯一对还没配对的对端开口的路径。 */
  private async pair(m: ImInbound, code: string): Promise<void> {
    const adapter = this.channels.get(m.channelId);
    if (!adapter) return;
    const redeemed = this.deps.pairing.redeem(m.channelId, m.peerId, code);
    if (!redeemed.ok) {
      await this.sendTo(
        adapter,
        m.peerId,
        redeemed.reason === "locked"
          ? "尝试次数太多，请稍后再试"
          : "配对码无效或已过期",
      );
      return;
    }
    const workspace = this.deps.workspaces.get(redeemed.workspaceId);
    if (!workspace) {
      await this.sendTo(adapter, m.peerId, "这个工作区已不存在");
      return;
    }
    // 已有聊天会被改绑并清掉旧会话指针
    const chat = this.deps.store.upsertChat({
      channelId: m.channelId,
      peerId: m.peerId,
      workspaceId: workspace.id,
    });
    this.chatOps.drop(chat.id);
    const latest = this.deps.library
      .list()
      .find((v) => v.workspaceId === workspace.id && v.lifecycle === "active");
    const bound: ImChat =
      latest === undefined
        ? chat
        : (this.deps.store.setBinding(chat.id, { sessionId: latest.id }) ??
          chat);
    await this.chatOps.restore([bound]);
    const lines = [`已绑定到工作区「${workspace.name}」`];
    if (latest) lines.push(`当前会话：「${latest.title}」`);
    lines.push("直接发消息就能对话，/help 看全部命令");
    await this.sendTo(adapter, m.peerId, lines.join("\n"));
  }

  private onAction(a: ImAction): void {
    const chat = this.deps.store.getChat(a.channelId, a.peerId);
    if (this.stopped || !chat) {
      void this.ack(a);
      return;
    }
    this.enqueue(chat.id, async () => {
      try {
        const fresh = this.deps.store.getChatById(chat.id);
        if (fresh) await this.chatOps.action(fresh, a.value);
      } catch (err) {
        this.deps.log.warn("IM 处理按钮失败", err);
      } finally {
        // 平台要应答点击，否则客户端一直转圈：成败都要 ack
        await this.ack(a);
      }
    });
  }

  private async ack(a: ImAction): Promise<void> {
    try {
      await a.ack();
    } catch (err) {
      this.deps.log.warn("IM 应答按钮失败", err);
    }
  }

  /** 还没有聊天记录的对端也要收到回复：网关自己经适配器发，异常吞掉。 */
  private async sendTo(
    adapter: ImAdapter,
    peerId: string,
    text: string,
  ): Promise<void> {
    try {
      await adapter.send(peerId, { kind: "text", text });
    } catch (err) {
      this.deps.log.warn("IM 发送失败", err);
    }
  }

  /** 同一聊天的消息串行：前一条完全结算（含附件落盘）后才开始下一条。 */
  private enqueue(chatId: string, task: () => Promise<void>): void {
    const prev = this.queues.get(chatId) ?? Promise.resolve();
    const next: Promise<void> = prev.then(task).catch(() => {});
    this.queues.set(chatId, next);
    void next.finally(() => {
      if (this.queues.get(chatId) === next) this.queues.delete(chatId);
    });
  }

  /** 第一次见这个 (渠道, 消息) 返回 true；超上限丢最早的一条。 */
  private firstSeen(channelId: string, msgId: string): boolean {
    const key = `${channelId}\u0000${msgId}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > SEEN_MAX) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }

  // ---- 其他会话的动静 ----

  private onFeed(e: FeedEvent): void {
    if (e.type === "session.removed") {
      this.kinds.delete(e.data.id);
      return;
    }
    this.noticeOthers(e.data.session);
  }

  /** 同一会话同一状态只提示一次；kind 为空表示回到运行态，清掉记录，下次再出现还会提示。 */
  private noticeOthers(v: SessionView): void {
    const kind = noticeKindOf(v);
    const last = this.kinds.get(v.id);
    if (kind === null) {
      this.kinds.delete(v.id);
      return;
    }
    this.kinds.set(v.id, kind);
    if (kind === last || v.workspaceId === null) return;
    const line = noticeLine(kind, v.title, v.no);
    for (const chat of this.deps.store.chatsOfWorkspace(v.workspaceId)) {
      // 当前连着的会话的输出自己会流过来，不再另发提示
      if (this.chatOps.currentSessionOf(chat.id) === v.id) continue;
      void this.chatOps.say(chat, line);
    }
  }
}
