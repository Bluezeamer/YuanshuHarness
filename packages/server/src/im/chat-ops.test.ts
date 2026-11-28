// 聊天的语义侧（docs/model/im.md §5、§6、§7）：命令、当前会话的解析、连接件、弹窗答复、附件与发消息。
import { expect, test, vi } from "vitest";
import {
  attachment,
  chatOf,
  FakeAdapter,
  FakeEntry,
  type ImKit,
  imKit,
  NOW_ISO,
  readableOf,
  slowAttachment,
  viewOf,
} from "../../test/support/im-gateway.js";
import type { SessionView } from "../session/library.js";
import { newSessionStart } from "../session/new-session.js";
import type { PromptData } from "../session/prompts.js";
import { ChatOps } from "./chat-ops.js";
import { helpText } from "./render.js";
import type { ImInbound, ImInboundAttachment } from "./types.js";

const APPROVAL: PromptData = {
  promptId: "p1",
  source: "approval",
  title: "允许运行吗",
  options: [
    { id: "allow", label: "仅此次通过" },
    { id: "deny", label: "拒绝" },
  ],
  expiresAt: NOW_ISO,
};

function setup() {
  const kit = imKit();
  const channel = kit.channel();
  const adapter = new FakeAdapter();
  kit.adapters.set(channel.id, adapter);
  const workspaceId = kit.workspaces.add("默认");
  const chat = chatOf(kit, channel.id, "peer-1", workspaceId);
  const ops = new ChatOps({
    ...kit.deps,
    adapterOf: (id) => kit.adapters.get(id),
  });
  return { kit, channel, adapter, workspaceId, chat, ops };
}

let seq = 0;
const nextMsgId = (): string => {
  seq += 1;
  return `m-${seq}`;
};

const inbound = (
  channelId: string,
  text: string,
  attachments: ImInbound["attachments"] = [],
  peerId = "peer-1",
): ImInbound => ({
  channelId,
  peerId,
  msgId: nextMsgId(),
  text,
  attachments,
});

/** 造一个会话放进假会话库。 */
const session = (
  kit: ImKit,
  workspaceId: string,
  over: Partial<SessionView> & { id: string },
): SessionView =>
  kit.library.put(viewOf({ workspaceId, title: over.id, ...over }));

const textsOf = (adapter: FakeAdapter): string[] => adapter.texts();

/** 等发件队列落地（ChatLink 的展示是异步入队的）。 */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

// ---- 发件与记账 ----

test("say 按平台上限分段发；proactive 只在变化时写库；异常吞掉", async () => {
  const { kit, adapter, chat, ops } = setup();
  adapter.caps.maxText = 20;
  const spy = vi.spyOn(kit.store, "setProactive");
  await ops.say(chat, "一二三四五六七八九十".repeat(5));
  expect(textsOf(adapter).length).toBeGreaterThan(1);
  expect(textsOf(adapter).join("")).toBe("一二三四五六七八九十".repeat(5));
  // 结果是 ok，与库里的 ok 相同：一次都不写
  expect(spy).not.toHaveBeenCalled();

  adapter.result = "blocked";
  await ops.say(chat, "好");
  expect(kit.store.getChatById(chat.id)?.proactive).toBe("blocked");
  expect(spy).toHaveBeenCalledTimes(1);
  // 还是 blocked：状态没变，不再写库
  await ops.say(chat, "好");
  expect(spy).toHaveBeenCalledTimes(1);

  adapter.result = "ok";
  await ops.say(chat, "好");
  expect(kit.store.getChatById(chat.id)?.proactive).toBe("ok");
  expect(spy).toHaveBeenCalledTimes(2);

  adapter.sendError = new Error("网络炸了");
  await ops.say(chat, "发不出去也要吞掉");
  expect(kit.logs.some((l) => l.includes("IM 发送失败"))).toBe(true);
});

test("渠道没在运行时不抛，只记一条日志", async () => {
  const { kit, chat, ops } = setup();
  kit.adapters.clear();
  await ops.say(chat, "你好");
  expect(kit.logs.some((l) => l.includes("渠道没在运行"))).toBe(true);
});

// ---- 命令 ----

test("/help 回帮助文本", async () => {
  const { channel, adapter, chat, ops } = setup();
  await ops.handle(chat, inbound(channel.id, "/help"));
  expect(textsOf(adapter)).toEqual([helpText()]);
});

test("已配对的聊天再发 /pair 提示用 /ws 改绑", async () => {
  const { channel, adapter, chat, ops } = setup();
  await ops.handle(chat, inbound(channel.id, "/pair ABCD2345"));
  expect(textsOf(adapter)).toEqual(["这个聊天已经配对了；要改绑工作区用 /ws"]);
});

test("/new 按工作区默认值建会话、绑定并回编号", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  kit.workspaces.defaults.set(workspaceId, { agentPresetId: "p-reviewer" });
  kit.pool.createView = (_id, _ws) => ({ no: "#0042" });

  await ops.handle(chat, inbound(channel.id, "/new"));

  const expected = newSessionStart(kit.pool, { agentPresetId: "p-reviewer" });
  expect(kit.pool.created).toEqual([
    { workspaceId, promptPresetId: "p-reviewer", config: expected.base },
  ]);
  // 可选字段为 undefined 的键不出现
  expect("modePresetIds" in (kit.pool.created[0] ?? {})).toBe(false);
  const bound = kit.store.getChatById(chat.id)?.sessionId;
  expect(bound).toBe("created-1");
  expect(kit.pool.acquired).toEqual(["created-1"]);
  expect(textsOf(adapter)).toEqual(["已新建会话 42，直接发消息开始"]);
});

test("/new 拿不到编号时不写编号", async () => {
  const { channel, adapter, chat, ops } = setup();
  await ops.handle(chat, inbound(channel.id, "/new"));
  expect(textsOf(adapter)).toEqual(["已新建会话，直接发消息开始"]);
});

test("/new 没有绑定工作区时提示 /ws", async () => {
  const { kit, channel, adapter, chat, ops } = setup();
  const unbound = kit.store.setBinding(chat.id, { workspaceId: null });
  await ops.handle(unbound as never, inbound(channel.id, "/new"));
  expect(textsOf(adapter)).toEqual(["这个聊天还没有绑定工作区，用 /ws 选一个"]);
  expect(kit.pool.created).toEqual([]);
});

test("/list 只列本工作区的 active 会话，当前会话有标记", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, {
    id: "s-1",
    no: "#0001",
    title: "重构登录",
    updatedAt: "2026-01-01T00:00:01.000Z",
    status: "blocked",
  });
  session(kit, workspaceId, {
    id: "s-2",
    no: "#0002",
    title: "每日资讯",
    updatedAt: "2026-01-01T00:00:02.000Z",
    unreadResult: true,
  });
  session(kit, workspaceId, {
    id: "s-3",
    no: "#0003",
    title: "归档的",
    lifecycle: "archived",
  });
  const other = kit.workspaces.add("别的");
  session(kit, other, { id: "s-4", no: "#0004", title: "别的工作区" });
  kit.store.setBinding(chat.id, { sessionId: "s-2" });

  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "/list"),
  );
  expect(textsOf(adapter)).toEqual([
    "▶ 2  每日资讯  · 新结果\n1  重构登录  · 等你处理",
  ]);
});

test("/list 超过 20 条时给数量提示", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  for (let i = 1; i <= 22; i += 1)
    session(kit, workspaceId, {
      id: `s-${String(i).padStart(2, "0")}`,
      no: `#${String(i).padStart(4, "0")}`,
      title: `会话${i}`,
      updatedAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
    });
  await ops.handle(chat, inbound(channel.id, "/list"));
  const text = textsOf(adapter).join("\n");
  expect(text.split("\n")).toHaveLength(21);
  expect(text.endsWith("…还有 2 个，用 /switch <编号> 直达")).toBe(true);
});

test("/switch：编号 42 与 #0042 都认，切换后绑定与连接件都换", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  session(kit, workspaceId, { id: "s-2", no: "#0042", title: "重构登录" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });

  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "/switch #0042"),
  );
  expect(kit.store.getChatById(chat.id)?.sessionId).toBe("s-2");
  expect(kit.pool.acquired).toEqual(["s-2"]);
  expect(textsOf(adapter)).toEqual(["已切换到「重构登录」"]);

  adapter.sent.length = 0;
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "/switch 42"),
  );
  expect(textsOf(adapter)).toEqual(["已经在这个会话里了"]);
});

test("/switch：找不到编号、缺参数", async () => {
  const { channel, adapter, chat, ops } = setup();
  await ops.handle(chat, inbound(channel.id, "/switch 7"));
  await ops.handle(chat, inbound(channel.id, "/s"));
  expect(textsOf(adapter)).toEqual([
    "没有编号为 7 的会话，/list 看看",
    "用法：/switch <编号>",
  ]);
});

test("/ws：列工作区、按名字与序号切换；切换先清会话指针再重新解析", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  const ws2 = kit.workspaces.add("实验");
  kit.workspaces.add("归档的", { archived: true });
  session(kit, ws2, { id: "s-live", no: "#0007", title: "实验会话" });

  await ops.handle(chat, inbound(channel.id, "/ws"));
  expect(textsOf(adapter)).toEqual(["▶ 1. 默认\n2. 实验\n/ws <序号> 切换"]);

  adapter.sent.length = 0;
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "/ws 实验"),
  );
  const after = kit.store.getChatById(chat.id);
  expect(after?.workspaceId).toBe(ws2);
  expect(after?.sessionId).toBe("s-live");
  expect(kit.pool.acquired).toEqual(["s-live"]);
  expect(textsOf(adapter)).toEqual([
    "已切到工作区「实验」，当前会话：「实验会话」",
  ]);

  adapter.sent.length = 0;
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "/ws 1"),
  );
  expect(kit.store.getChatById(chat.id)?.workspaceId).toBe(workspaceId);
  // 切回去的那个工作区没有会话：指针为空，等第一条消息新建
  expect(kit.store.getChatById(chat.id)?.sessionId).toBeNull();
  expect(textsOf(adapter)).toEqual([
    "已切到工作区「默认」，这个工作区还没有会话，直接发消息就会新建一个",
  ]);
});

test("/ws：找不到工作区", async () => {
  const { channel, adapter, chat, ops } = setup();
  await ops.handle(chat, inbound(channel.id, "/ws 9"));
  await ops.handle(chat, inbound(channel.id, "/ws 不存在的"));
  expect(textsOf(adapter)).toEqual([
    "没有这个工作区，/ws 看看",
    "没有这个工作区，/ws 看看",
  ]);
});

test("/stop：有连接件就停并回话，没有就说明", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  await ops.handle(chat, inbound(channel.id, "/stop"));
  expect(textsOf(adapter)).toEqual(["现在没有在运行的会话"]);

  adapter.sent.length = 0;
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await ops.restore([kit.store.getChatById(chat.id) as never]);
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "/stop"),
  );
  expect(textsOf(adapter)).toEqual(["已请求停止"]);
  expect(kit.pool.entries.get("s-1")?.stopped).toBe(1);
});

// ---- 普通消息 ----

test("没有当前会话时新建并直接发；附件路径一起带上", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();

  await ops.handle(chat, inbound(channel.id, "你好"));
  expect(kit.pool.created).toHaveLength(1);
  expect(kit.pool.created[0]?.workspaceId).toBe(workspaceId);
  expect(kit.pool.sentMessages).toEqual([
    { id: "created-1", text: "你好", paths: [] },
  ]);
  // 新建不额外回话
  expect(textsOf(adapter)).toEqual([]);

  // 已有会话：复用，不再新建
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "再说一句", [attachment("图.png")]),
  );
  expect(kit.pool.created).toHaveLength(1);
  expect(kit.pool.sentMessages.at(-1)).toEqual({
    id: "created-1",
    text: "再说一句",
    paths: ["./2026-01-01/图.png"],
  });
  expect(kit.saved.map((s) => s.name)).toEqual(["图.png"]);
});

test("未绑定工作区：普通消息回提示，不发", async () => {
  const { kit, channel, adapter, chat, ops } = setup();
  const unbound = kit.store.setBinding(chat.id, { workspaceId: null });
  await ops.handle(unbound as never, inbound(channel.id, "你好"));
  expect(textsOf(adapter)).toEqual(["这个聊天还没有绑定工作区，用 /ws 选一个"]);
  expect(kit.pool.sentMessages).toEqual([]);
});

test("sendUserMessage 抛错时回原因", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  kit.pool.sendError = new Error("会话已关闭");
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "你好"),
  );
  expect(textsOf(adapter)).toEqual(["会话已关闭"]);
});

test("空文本且没有附件：不建会话、不发、不回话", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await ops.handle(chat, inbound(channel.id, "   "));
  expect(kit.pool.created).toEqual([]);
  expect(kit.pool.sentMessages).toEqual([]);
  expect(textsOf(adapter)).toEqual([]);
});

test("附件落盘失败：整体不发，回原因", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  kit.saveError = { name: "坏.pdf", error: new Error("文件太大") };

  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "看看这个", [
      attachment("好.png"),
      attachment("坏.pdf"),
    ]),
  );
  expect(kit.pool.sentMessages).toEqual([]);
  expect(textsOf(adapter)).toEqual(["附件「坏.pdf」没能收下：文件太大"]);
});

test("带附件的 /new 当普通消息发出去", async () => {
  const { kit, channel, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "/new", [attachment("a.txt")]),
  );
  expect(kit.pool.sentMessages).toEqual([
    { id: "s-1", text: "/new", paths: ["./2026-01-01/a.txt"] },
  ]);
});

/** 语音附件：转写 + 落盘的 wav。 */
const voice = (transcript: string): ImInboundAttachment => ({
  name: "voice.wav",
  mime: "audio/wav",
  voice: { transcript },
  open: async () => readableOf("wav"),
});

const VOICE_MARK = "[voice message, speech-to-text by the platform";

test("语音：转写当文字发给模型（带标记行），wav 作附件落盘", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "", [voice("明天下午三点开会")]),
  );
  const sent = kit.pool.sentMessages[0];
  expect(sent?.text).toBe(
    `${VOICE_MARK}, may contain errors] 明天下午三点开会`,
  );
  expect(sent?.paths).toEqual(["./2026-01-01/voice.wav"]);
  expect(textsOf(adapter)).toEqual([]);
});

test("语音没有转写：回一句，不建会话、不落盘、不调模型", async () => {
  const { kit, channel, adapter, chat, ops } = setup();
  await ops.handle(chat, inbound(channel.id, "", [voice("   ")]));
  expect(textsOf(adapter)).toEqual(["没能把语音转成文字，请改发文字"]);
  expect(kit.pool.created).toEqual([]);
  expect(kit.pool.sentMessages).toEqual([]);
  expect(kit.saved).toEqual([]);
});

test("文字与语音同时有：两者都在，文字在前", async () => {
  const { kit, channel, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "看这个", [voice("这段代码对么")]),
  );
  expect(kit.pool.sentMessages[0]?.text).toBe(
    `看这个\n${VOICE_MARK}, may contain errors] 这段代码对么`,
  );
});

test("会话打开失败时回「会话打开失败，稍后再试」", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  kit.pool.acquireNull = true;
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "你好"),
  );
  expect(textsOf(adapter)).toEqual(["会话打开失败，稍后再试"]);
  expect(kit.pool.sentMessages).toEqual([]);
});

test("/new、/switch、/ws 打不开会话时也回「会话打开失败」，不假装成功", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  session(kit, workspaceId, { id: "s-2", no: "#0002", title: "二" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  kit.pool.acquireNull = true;
  const fresh = () => kit.store.getChatById(chat.id) as never;
  await ops.handle(fresh(), inbound(channel.id, "/new"));
  await ops.handle(fresh(), inbound(channel.id, "/switch 2"));
  await ops.handle(fresh(), inbound(channel.id, "/ws 1"));
  expect(textsOf(adapter)).toEqual([
    "会话打开失败，稍后再试",
    "会话打开失败，稍后再试",
    "会话打开失败，稍后再试",
  ]);
});

// ---- 弹窗 ----

/** 让连接件连上一个带待答弹窗的会话。 */
async function connected(kit: ImKit, chatId: string) {
  const entry = new FakeEntry();
  entry.prompts = [APPROVAL];
  kit.pool.entries.set("s-1", entry);
  await kit.chatOps.restore([kit.store.getChatById(chatId) as never]);
  await flush();
  return entry;
}

test("有待答弹窗时「1」作答；结果走会话帧，不另回话", async () => {
  const { kit, channel, adapter, workspaceId, chat } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const entry = await connected(kit, chat.id);
  expect(textsOf(adapter).join("\n")).toContain("1. 仅此次通过");
  adapter.sent.length = 0;

  await kit.handleFake(chat.id, channel.id, "1");
  expect(entry.answers).toEqual([{ promptId: "p1", optionId: "allow" }]);
  expect(textsOf(adapter)).toEqual([]);
  expect(kit.pool.sentMessages).toEqual([]);
});

test("有待答弹窗时无关文字：提醒 + 重新展示，不当普通消息转发", async () => {
  const { kit, channel, adapter, workspaceId, chat } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const entry = await connected(kit, chat.id);
  adapter.sent.length = 0;

  await kit.handleFake(chat.id, channel.id, "随便说点什么");
  const sent = textsOf(adapter).join("\n");
  expect(sent).toContain("有一个待答的问题，请按提示作答");
  // 重新展示的弹窗文本里带编号选项
  expect(sent).toContain("1. 仅此次通过");
  expect(kit.pool.sentMessages).toEqual([]);
  expect(entry.answers).toEqual([]);
});

test("有待答弹窗时发语音：不当答案，只提醒 + 重新展示", async () => {
  const { kit, channel, adapter, workspaceId, chat } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const entry = await connected(kit, chat.id);
  adapter.sent.length = 0;

  await kit.chatOps.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "", [voice("1")]),
  );
  expect(textsOf(adapter).join("\n")).toContain(
    "有一个待答的问题，请按提示作答",
  );
  expect(entry.answers).toEqual([]);
  expect(kit.pool.sentMessages).toEqual([]);
});

test("/approve 与 /deny 理由 都交给弹窗", async () => {
  const { kit, channel, adapter, workspaceId, chat } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const entry = await connected(kit, chat.id);
  adapter.sent.length = 0;

  await kit.handleFake(chat.id, channel.id, "/deny 不需要");
  expect(entry.answers).toEqual([
    { promptId: "p1", optionId: "deny", text: "不需要" },
  ]);
  expect(textsOf(adapter)).toEqual([]);
});

test("没有待答弹窗时 /approve 说明没有弹窗", async () => {
  const { kit, channel, adapter, workspaceId, chat } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await kit.chatOps.restore([kit.store.getChatById(chat.id) as never]);
  await flush();
  adapter.sent.length = 0;

  await kit.handleFake(chat.id, channel.id, "/approve");
  expect(textsOf(adapter)).toEqual(["现在没有待答的弹窗"]);
});

test("按钮点击：对得上就作答，对不上或没有连接件回失效", async () => {
  const { kit, adapter, workspaceId, chat } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const entry = await connected(kit, chat.id);
  adapter.sent.length = 0;

  await kit.actionFake(chat.id, "p1:allow");
  expect(entry.answers).toEqual([{ promptId: "p1", optionId: "allow" }]);
  expect(textsOf(adapter)).toEqual([]);

  await kit.actionFake(chat.id, "nope:allow");
  expect(textsOf(adapter)).toEqual(["这个选择已经失效或已被处理"]);

  kit.chatOps.drop(chat.id);
  adapter.sent.length = 0;
  await kit.actionFake(chat.id, "p1:allow");
  expect(textsOf(adapter)).toEqual(["这个选择已经失效或已被处理"]);
});

// ---- 当前会话的解析与恢复 ----

test("绑定会话已归档：退到本工作区最近的 active 会话并写回库", async () => {
  const { kit, channel, adapter, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, {
    id: "old",
    no: "#0001",
    title: "旧",
    lifecycle: "archived",
  });
  session(kit, workspaceId, { id: "live", no: "#0002", title: "活" });
  kit.store.setBinding(chat.id, { sessionId: "old" });

  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "你好"),
  );
  expect(kit.store.getChatById(chat.id)?.sessionId).toBe("live");
  expect(kit.pool.sentMessages).toEqual([
    { id: "live", text: "你好", paths: [] },
  ]);
  expect(textsOf(adapter)).toEqual([]);
});

test("绑定的会话在别的工作区时不用它，指针回到本工作区", async () => {
  const { kit, channel, workspaceId, chat, ops } = setup();
  const other = kit.workspaces.add("别的");
  session(kit, other, { id: "s-other", no: "#0001", title: "别处" });
  kit.store.setBinding(chat.id, { sessionId: "s-other" });
  await ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "/list"),
  );
  expect(kit.store.getChatById(chat.id)?.sessionId).toBeNull();
  expect(workspaceId).toBeTruthy();
});

test("restore：有当前会话的聊天连上；解析不到会话的只记日志", async () => {
  const { kit, channel, workspaceId, chat, ops } = setup();
  const empty = kit.workspaces.add("空的");
  const stale = chatOf(kit, channel.id, "peer-2", empty);
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  // 绑的会话已归档，本工作区也没有别的会话：解析为空，不动它
  kit.store.setBinding(stale.id, { sessionId: "s-gone" });
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  session(kit, workspaceId, {
    id: "s-gone",
    no: "#0002",
    title: "归档",
    lifecycle: "archived",
  });

  await ops.restore(kit.store.listChats(channel.id));
  expect(kit.pool.acquired).toEqual(["s-1"]);
  expect(ops.currentSessionOf(chat.id)).toBe("s-1");
  expect(ops.currentSessionOf(stale.id)).toBeNull();
  expect(kit.logs.some((l) => l.includes("没有可连接的会话"))).toBe(true);
});

test("restore：绑的会话归档时退到本工作区最近的 active 会话", async () => {
  const { kit, channel, workspaceId, chat, ops } = setup();
  kit.store.setBinding(chat.id, { sessionId: "s-gone" });
  session(kit, workspaceId, {
    id: "s-gone",
    no: "#0002",
    title: "归档",
    lifecycle: "archived",
  });
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });

  await ops.restore(kit.store.listChats(channel.id));
  expect(kit.pool.acquired).toEqual(["s-1"]);
  expect(kit.store.getChatById(chat.id)?.sessionId).toBe("s-1");
  expect(ops.currentSessionOf(chat.id)).toBe("s-1");
});

test("drop 与 dropChannel 释放连接件", async () => {
  const { kit, channel, workspaceId, chat, ops } = setup();
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await ops.restore([kit.store.getChatById(chat.id) as never]);
  expect(ops.currentSessionOf(chat.id)).toBe("s-1");
  ops.drop(chat.id);
  expect(ops.currentSessionOf(chat.id)).toBeNull();

  await ops.restore([kit.store.getChatById(chat.id) as never]);
  expect(ops.currentSessionOf(chat.id)).toBe("s-1");
  ops.dropChannel(channel.id);
  expect(ops.currentSessionOf(chat.id)).toBeNull();
});

test("慢附件不影响别的聊天（串行是网关的事，语义侧不互相等）", async () => {
  const { kit, channel, workspaceId, chat, ops } = setup();
  const other = chatOf(kit, channel.id, "peer-2", workspaceId);
  session(kit, workspaceId, { id: "s-1", no: "#0001", title: "一" });
  session(kit, workspaceId, { id: "s-2", no: "#0002", title: "二" });
  kit.store.setBinding(chat.id, { sessionId: "s-1" });
  kit.store.setBinding(other.id, { sessionId: "s-2" });
  const slow = slowAttachment("慢.bin");

  const first = ops.handle(
    kit.store.getChatById(chat.id) as never,
    inbound(channel.id, "带附件", [slow.att]),
  );
  await ops.handle(
    kit.store.getChatById(other.id) as never,
    inbound(channel.id, "你好", [], "peer-2"),
  );
  expect(kit.pool.sentMessages).toEqual([
    { id: "s-2", text: "你好", paths: [] },
  ]);
  slow.release();
  await first;
  expect(kit.pool.sentMessages.at(-1)?.id).toBe("s-1");
});
