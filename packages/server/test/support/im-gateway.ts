// IM 网关测试的假对象（im/gateway.test.ts、im/chat-ops.test.ts 共用）：假适配器、假会话条目与假池、
// 假会话库 / 工作区服务 / 列表流；库用真的 ImStore（临时库），配对码用真的 ImPairing（假时钟）。
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { ChatOps } from "../../src/im/chat-ops.js";
import type { LinkEntry } from "../../src/im/link.js";
import { ImPairing } from "../../src/im/pairing.js";
import type {
  GatewayLibrary,
  GatewayPool,
  GatewayWorkspaces,
  ImGatewayDeps,
} from "../../src/im/ports.js";
import type {
  ImAction,
  ImAdapter,
  ImCaps,
  ImHandlers,
  ImInbound,
  ImInboundAttachment,
  ImOut,
  ImSendResult,
} from "../../src/im/types.js";
import type { SessionView } from "../../src/session/library.js";
import type {
  PresetChoice,
  PresetSelection,
} from "../../src/session/preset-selection.js";
import type { PromptData } from "../../src/session/prompts.js";
import type { FeedEvent } from "../../src/session/session-feed.js";
import { openDatabase } from "../../src/store/db.js";
import { type ImChannel, type ImChat, ImStore } from "../../src/store/im.js";
import type { WorkspaceDefaults } from "../../src/store/workspaces.js";
import { WorkspaceStore } from "../../src/store/workspaces.js";
import { makeTmpDir } from "./tmp-registry.js";

export const NOW = 1_800_000_000_000;
let fakeSeq = 0;
const nextFakeMsgId = (): string => {
  fakeSeq += 1;
  return `fake-${fakeSeq}`;
};
export const NOW_ISO = new Date(NOW).toISOString();

// ---- 假适配器 ----

export interface FakeSent {
  peerId: string;
  out: ImOut;
}

export class FakeAdapter implements ImAdapter {
  readonly caps: ImCaps;
  readonly sent: FakeSent[] = [];
  result: ImSendResult = "ok";
  sendError: Error | null = null;
  startError: Error | null = null;
  started = 0;
  stopped = 0;
  on: ImHandlers | null = null;

  /** 默认是最小的能力集（纯文本、不能发文件）；要测图片 / 文件就覆盖这几项。 */
  constructor(over: Partial<ImCaps> = {}) {
    this.caps = {
      maxText: 4000,
      stream: false,
      edit: false,
      buttons: false,
      typing: false,
      files: false,
      ...over,
    };
  }

  async start(on: ImHandlers): Promise<void> {
    this.started++;
    if (this.startError) throw this.startError;
    this.on = on;
  }

  async stop(): Promise<void> {
    this.stopped++;
  }

  async send(peerId: string, out: ImOut): Promise<ImSendResult> {
    if (this.sendError) throw this.sendError;
    this.sent.push({ peerId, out });
    return this.result;
  }

  /** 发出去的文字（choices 记成 `[choices]`）。 */
  texts(): string[] {
    return this.sent.map((s) =>
      s.out.kind === "text" ? s.out.text : `[${s.out.kind}]`,
    );
  }

  /** 手动推一条入站消息。 */
  message(m: ImInbound): void {
    this.on?.message(m);
  }

  action(a: ImAction): void {
    this.on?.action(a);
  }
}

// ---- 假会话条目与假池 ----

type Subscriber = { send(frame: string): void };

export class FakeEntry implements LinkEntry {
  readonly subs = new Set<Subscriber>();
  readonly answers: { promptId: string; optionId?: unknown; text?: unknown }[] =
    [];
  prompts: PromptData[] = [];
  stopped = 0;

  subscribe(sub: Subscriber): () => void {
    this.subs.add(sub);
    sub.send(this.snapshot());
    return () => this.subs.delete(sub);
  }

  snapshot(): string {
    return JSON.stringify({
      type: "snapshot",
      data: { prompts: this.prompts, running: false },
    });
  }

  /** 推一帧（type + data）。 */
  push(type: string, data: Record<string, unknown> = {}): void {
    const frame = JSON.stringify({ type, data });
    for (const sub of this.subs) sub.send(frame);
  }

  /** 落定一个弹窗：从快照里去掉并推 prompt.resolved。 */
  resolve(promptId: string, outcome = "answered"): void {
    this.prompts = this.prompts.filter((p) => p.promptId !== promptId);
    this.push("prompt.resolved", { promptId, outcome });
  }

  async stop(): Promise<void> {
    this.stopped++;
  }

  answerPrompt(
    promptId: string,
    a: { optionId?: unknown; text?: unknown },
  ): void {
    if (!this.prompts.some((p) => p.promptId === promptId))
      throw Object.assign(new Error("弹窗不存在"), { code: "prompt_unknown" });
    this.answers.push({ promptId, ...a });
  }
}

export class FakePool implements GatewayPool {
  readonly entries = new Map<string, FakeEntry>();
  readonly acquired: string[] = [];
  readonly created: {
    workspaceId: string;
    promptPresetId?: string;
    modePresetIds?: string[];
    config: unknown;
  }[] = [];
  readonly sentMessages: {
    id: string;
    text: string;
    paths: readonly string[];
  }[] = [];
  acquireNull = false;
  sendError: Error | null = null;
  createError: Error | null = null;
  /** 建出来的会话在假会话库里的样子（`/new` 要读编号等）；缺省只有 id 与工作区。 */
  createView:
    | ((id: string, workspaceId: string) => Partial<SessionView>)
    | null = null;

  async acquire(id: string): Promise<LinkEntry | null> {
    this.acquired.push(id);
    if (this.acquireNull) return null;
    const entry = this.entries.get(id) ?? new FakeEntry();
    this.entries.set(id, entry);
    return entry;
  }

  async create(opts: {
    workspaceId: string;
    promptPresetId?: string;
    modePresetIds?: string[];
    config: unknown;
  }): Promise<{ id: string }> {
    if (this.createError) throw this.createError;
    this.created.push(opts);
    const id = `created-${this.created.length}`;
    // 真的池建完会话就在库里了：假的也跟上（普通消息的第二条要复用它）
    const over = this.createView?.(id, opts.workspaceId) ?? {};
    this.library?.put(
      viewOf({ id, workspaceId: opts.workspaceId, title: id, ...over }),
    );
    return { id };
  }

  /** create 时顺手把新会话放进假会话库（`/new` 要读它的编号）。 */
  library: FakeLibrary | null = null;

  async sendUserMessage(
    id: string,
    text: string,
    paths: readonly string[],
  ): Promise<void> {
    if (this.sendError) throw this.sendError;
    this.sentMessages.push({ id, text, paths });
  }

  choosePresets(_choice: PresetChoice = {}): PresetSelection | null {
    return null;
  }
}

// ---- 假会话库 / 工作区 / 列表流 ----

export const viewOf = (
  over: Partial<SessionView> & { id: string },
): SessionView => ({
  name: null,
  preview: null,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
  running: false,
  directoryId: "dir-1",
  promptPresetId: null,
  modePresetIds: [],
  activeModeId: null,
  title: "新对话",
  no: null,
  status: "idle",
  lifecycle: "active",
  workspaceId: null,
  parentSessionId: null,
  forkEntryId: null,
  unreadResult: false,
  unreadError: false,
  pinned: false,
  ...over,
});

export class FakeLibrary implements GatewayLibrary {
  views: SessionView[] = [];

  list(): SessionView[] {
    return [...this.views].sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
  }

  get(id: string): SessionView | null | undefined {
    return this.views.find((v) => v.id === id) ?? null;
  }

  put(view: SessionView): SessionView {
    this.views = [...this.views.filter((v) => v.id !== view.id), view];
    return view;
  }

  remove(id: string): void {
    this.views = this.views.filter((v) => v.id !== id);
  }
}

export class FakeWorkspaces implements GatewayWorkspaces {
  items: { id: string; name: string; archived: boolean }[] = [];
  defaults = new Map<string, WorkspaceDefaults>();

  // 真的 WorkspaceStore 只用来建出真实的库行（im_chats.workspace_id 有外键）；归档与默认值留在内存里。
  constructor(private readonly store: WorkspaceStore) {}

  list(): { id: string; name: string; archived: boolean }[] {
    return [...this.items];
  }

  get(id: string): { id: string; name: string; archived: boolean } | null {
    return this.items.find((w) => w.id === id) ?? null;
  }

  defaultsFor(id: string): WorkspaceDefaults | null {
    return this.defaults.get(id) ?? null;
  }

  add(
    name: string,
    over: { archived?: boolean; defaults?: WorkspaceDefaults } = {},
  ): string {
    const id = this.store.create({ name }).id;
    this.items.push({ id, name, archived: over.archived === true });
    if (over.defaults) this.defaults.set(id, over.defaults);
    return id;
  }
}

export class FakeFeed {
  readonly subs = new Set<(e: FeedEvent) => void>();

  subscribe(fn: (e: FeedEvent) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  emit(e: FeedEvent): void {
    for (const fn of this.subs) fn(e);
  }

  get size(): number {
    return this.subs.size;
  }
}

// ---- 附件 ----

/** 一个可以卡住的附件流：open 返回的 Promise 由调用方结算。 */
export function slowAttachment(name: string): {
  att: ImInboundAttachment;
  release(): void;
  fail(err: Error): void;
} {
  let settle: (r: Readable) => void = () => {};
  let reject: (e: Error) => void = () => {};
  const data = new Promise<Readable>((ok, bad) => {
    settle = ok;
    reject = bad;
  });
  return {
    att: { name, open: () => data },
    release: () => settle(readableOf()),
    fail: (err) => reject(err),
  };
}

/** 立刻可读的流。 */
export const readableOf = (text = ""): Readable => Readable.from([text]);

export function attachment(name: string): ImInboundAttachment {
  return { name, open: async () => readableOf("x") };
}

// ---- 一次性把依赖装好 ----

export interface ImKit {
  deps: ImGatewayDeps;
  store: ImStore;
  workspacesStore: WorkspaceStore;
  pairing: ImPairing;
  pool: FakePool;
  library: FakeLibrary;
  workspaces: FakeWorkspaces;
  feed: FakeFeed;
  adapters: Map<string, FakeAdapter>;
  saved: { sessionId: string; name: string; data: Readable }[];
  /** 名字对上才失败（其他附件照常落盘）。 */
  saveError: { name: string; error: Error } | null;
  logs: string[];
  clock: { t: number };
  channel(platform?: "qq" | "dingtalk", name?: string): ImChannel;
  adapterOf(channelId: string): FakeAdapter;
  /** 直接走 ChatOps（不经过网关的串行队列，也不碰 store.touchInbound 之外的网关逻辑）。 */
  chatOps: ChatOps;
  handleFake(chatId: string, channelId: string, text: string): Promise<void>;
  actionFake(chatId: string, value: string): Promise<void>;
}

export function imKit(): ImKit {
  const db = openDatabase(makeTmpDir("yuanshu-im-gateway-"));
  const clock = { t: NOW };
  const store = new ImStore(db, randomBytes(32), () => clock.t);
  const workspacesStore = new WorkspaceStore(db);
  const pairing = new ImPairing(() => clock.t);
  const pool = new FakePool();
  const library = new FakeLibrary();
  pool.library = library;
  const workspaces = new FakeWorkspaces(workspacesStore);
  const feed = new FakeFeed();
  const adapters = new Map<string, FakeAdapter>();
  const saved: { sessionId: string; name: string; data: Readable }[] = [];
  const logs: string[] = [];
  const kit: ImKit = {
    // 每个 kit 一个可变对象：测试可以替换 saveAttachment 的行为
    deps: null as unknown as ImGatewayDeps,
    store,
    workspacesStore,
    pairing,
    pool,
    library,
    workspaces,
    feed,
    adapters,
    saved,
    saveError: null,
    logs,
    clock,
    channel: (platform = "qq", name = "测试机器人") =>
      store.createChannel({ platform, name, credentials: { appId: "1" } }),
    adapterOf: (channelId) => {
      const a = adapters.get(channelId);
      if (!a) throw new Error("没有这个渠道的适配器");
      return a;
    },
    chatOps: null as unknown as ChatOps,
    handleFake: () => Promise.resolve(),
    actionFake: () => Promise.resolve(),
  };
  kit.deps = {
    store,
    pairing,
    pool,
    library,
    workspaces,
    feed,
    saveAttachment: async (sessionId, name, data) => {
      saved.push({ sessionId, name, data });
      if (kit.saveError?.name === name) throw kit.saveError.error;
      return `./2026-01-01/${name}`;
    },
    readFile: async () => null,
    createAdapter: (channel) => kit.adapterOf(channel.id),
    log: {
      info: (m) => logs.push(m),
      warn: (m, err) =>
        logs.push(err === undefined ? m : `${m}: ${String(err)}`),
    },
  };
  const ops = new ChatOps({ ...kit.deps, adapterOf: (id) => adapters.get(id) });
  kit.chatOps = ops;
  kit.handleFake = async (chatId, channelId, text) => {
    const chat = store.getChatById(chatId);
    if (!chat) throw new Error("没有这个聊天");
    await ops.handle(chat, {
      channelId,
      peerId: chat.peerId,
      msgId: nextFakeMsgId(),
      text,
      attachments: [],
    });
  };
  kit.actionFake = async (chatId, value) => {
    const chat = store.getChatById(chatId);
    if (!chat) throw new Error("没有这个聊天");
    await ops.action(chat, value);
  };
  return kit;
}

/** 造一个已配对的聊天。 */
export function chatOf(
  kit: ImKit,
  channelId: string,
  peerId: string,
  workspaceId: string,
): ImChat {
  return kit.store.upsertChat({ channelId, peerId, workspaceId });
}
