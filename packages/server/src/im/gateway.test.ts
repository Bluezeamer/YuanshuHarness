// IM 网关的传输侧（docs/model/im.md §3、§4、§8）：渠道启停与重载、去重与配对、同一聊天的串行队列、
// 按钮点击、其他会话的动静、定时任务结果；以及真实对象满足 ports.ts 的编译期检查。
import { expect, test, vi } from "vitest";
import {
  attachment,
  chatOf,
  FakeAdapter,
  FakeEntry,
  type ImKit,
  imKit,
  NOW_ISO,
  slowAttachment,
  viewOf,
} from "../../test/support/im-gateway.js";
import { type TaskPushKind, taskPushBody, taskPushKind } from "../push/task.js";
import { scriptTask, sessionTask } from "../schedule/testkit.js";
import type { ScriptSpec, TaskRecord, TaskRun } from "../schedule/types.js";
import type { SessionLibrary } from "../session/library.js";
import type { SessionPool } from "../session/pool.js";
import type { SessionFeed } from "../session/session-feed.js";
import type { WorkspaceService } from "../session/workspaces.js";
import { ImGateway, ImGatewayError } from "./gateway.js";
import { ImPairingError } from "./pairing.js";
import type {
  GatewayFeed,
  GatewayLibrary,
  GatewayPool,
  GatewayWorkspaces,
} from "./ports.js";
import type { ImAction, ImInbound } from "./types.js";

// 真实对象必须结构上满足网关的窄接口（不满足就说明 ports.ts 该放宽）。
const _pool: GatewayPool = null as unknown as SessionPool;
const _library: GatewayLibrary = null as unknown as SessionLibrary;
const _workspaces: GatewayWorkspaces = null as unknown as WorkspaceService;
const _feed: GatewayFeed = null as unknown as SessionFeed;

void [_pool, _library, _workspaces, _feed];

let seq = 0;
const nextMsgId = (): string => {
  seq += 1;
  return `m-${seq}`;
};

const inbound = (
  channelId: string,
  peerId: string,
  text: string,
  attachments: ImInbound["attachments"] = [],
): ImInbound => ({
  channelId,
  peerId,
  msgId: nextMsgId(),
  text,
  attachments,
});

const action = (
  channelId: string,
  peerId: string,
  value: string,
): ImAction & { acks: number } => {
  const a = {
    channelId,
    peerId,
    value,
    acks: 0,
    async ack(): Promise<void> {
      a.acks += 1;
    },
  };
  return a;
};

/** 让排队的任务落地。 */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const flushTwice = async () => {
  await flush();
  await flush();
};

interface Setup {
  kit: ImKit;
  gateway: ImGateway;
  channelId: string;
  adapter: FakeAdapter;
  workspaceId: string;
}

const setup = async (
  over: { workspace?: boolean; start?: boolean } = {},
): Promise<Setup> => {
  const kit = imKit();
  const channel = kit.channel();
  const adapter = new FakeAdapter();
  kit.adapters.set(channel.id, adapter);
  const workspaceId =
    over.workspace === false ? "" : kit.workspaces.add("默认");
  const gateway = new ImGateway(kit.deps);
  if (over.start !== false) await gateway.start();
  return { kit, gateway, channelId: channel.id, adapter, workspaceId };
};

const peerChat = (s: Setup, peerId = "peer-1") =>
  chatOf(s.kit, s.channelId, peerId, s.workspaceId);

const textsOf = (adapter: FakeAdapter): string[] => adapter.texts();

// ---- 没配对 / 配对 ----

test("没配对的对端：沉默，日志只留渠道与对端 id 的前 8 位", async () => {
  const s = await setup();
  s.adapter.message(inbound(s.channelId, "unknown-peer-xyz", "你好"));
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([]);
  expect(s.kit.pool.sentMessages).toEqual([]);
  const line = s.kit.logs.find((l) => l.includes("未配对")) ?? "";
  expect(line).toContain(s.channelId);
  expect(line).toContain("unknown-");
  expect(line).not.toContain("unknown-peer-xyz");
  expect(line).not.toContain("你好");
});

test("/pair：无效码、连错 5 次锁定", async () => {
  const s = await setup();
  const { code } = s.gateway.createPairing(s.channelId, s.workspaceId);
  for (let i = 0; i < 5; i += 1) {
    s.adapter.message(inbound(s.channelId, "peer-1", "/pair WRONG111"));
    await flushTwice();
  }
  expect(textsOf(s.adapter).slice(-1)).toEqual(["配对码无效或已过期"]);

  // 锁定期内连正确的码也算锁定，且不消耗它
  s.adapter.message(inbound(s.channelId, "peer-1", `/pair ${code}`));
  await flushTwice();
  expect(textsOf(s.adapter).slice(-1)).toEqual(["尝试次数太多，请稍后再试"]);
  expect(s.kit.store.getChat(s.channelId, "peer-1")).toBeUndefined();
});

test("/pair：正确码建聊天、绑工作区、恢复当前会话并回复内容", async () => {
  const s = await setup();
  s.kit.library.put(
    viewOf({ id: "s-live", workspaceId: s.workspaceId, title: "在聊的" }),
  );
  const { code } = s.gateway.createPairing(s.channelId, s.workspaceId);

  s.adapter.message(inbound(s.channelId, "peer-1", `/pair ${code}`));
  await flushTwice();

  const chat = s.kit.store.getChat(s.channelId, "peer-1");
  expect(chat?.workspaceId).toBe(s.workspaceId);
  expect(chat?.sessionId).toBe("s-live");
  expect(s.kit.pool.acquired).toEqual(["s-live"]);
  expect(textsOf(s.adapter).join("\n")).toBe(
    "已绑定到工作区「默认」\n当前会话：「在聊的」\n直接发消息就能对话，/help 看全部命令",
  );
});

test("/pair：工作区里没有会话时只回绑定成功", async () => {
  const s = await setup();
  const { code } = s.gateway.createPairing(s.channelId, s.workspaceId);
  s.adapter.message(
    inbound(s.channelId, "peer-1", `/pair ${code.toLowerCase()}`),
  );
  await flushTwice();
  expect(s.kit.store.getChat(s.channelId, "peer-1")?.sessionId).toBeNull();
  expect(textsOf(s.adapter)).toEqual([
    "已绑定到工作区「默认」\n直接发消息就能对话，/help 看全部命令",
  ]);
});

test("/pair：已配对的聊天改绑，旧会话指针被清空", async () => {
  const s = await setup();
  const chat = peerChat(s);
  s.kit.store.setBinding(chat.id, { sessionId: "s-old" });
  const other = s.kit.workspaces.add("另一个");
  const { code } = s.gateway.createPairing(s.channelId, other);

  s.adapter.message(inbound(s.channelId, "peer-1", `/pair ${code}`));
  await flushTwice();

  const after = s.kit.store.getChat(chat.channelId, chat.peerId);
  expect(after?.id).toBe(chat.id);
  expect(after?.workspaceId).toBe(other);
  // 新工作区没有会话：指针为空
  expect(after?.sessionId).toBeNull();
  expect(textsOf(s.adapter).join("\n")).toContain("已绑定到工作区「另一个」");
});

test("/pair：工作区已不存在时提示", async () => {
  const s = await setup();
  const { code } = s.gateway.createPairing(s.channelId, s.workspaceId);
  // 码已经生成，工作区随后被删
  s.kit.workspaces.items = [];
  s.adapter.message(inbound(s.channelId, "peer-1", `/pair ${code}`));
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual(["这个工作区已不存在"]);
  expect(s.kit.store.getChat(s.channelId, "peer-1")).toBeUndefined();
});

test("网关对 /pair 不看是否已配对：码有效就照常兑换（改绑）", async () => {
  const s = await setup();
  peerChat(s);
  const { code } = s.gateway.createPairing(s.channelId, s.workspaceId);
  s.adapter.message(inbound(s.channelId, "peer-1", `/pair ${code}`));
  await flushTwice();
  expect(textsOf(s.adapter).join("\n")).toContain("已绑定到工作区「默认」");
});

test("渠道启动时给有当前会话的聊天恢复连接件", async () => {
  const kit = imKit();
  const channel = kit.channel();
  kit.adapters.set(channel.id, new FakeAdapter());
  const workspaceId = kit.workspaces.add("默认");
  const chat = chatOf(kit, channel.id, "peer-1", workspaceId);
  kit.library.put(viewOf({ id: "s-1", workspaceId, title: "一", no: "#0001" }));
  kit.store.setBinding(chat.id, { sessionId: "s-1" });

  const gateway = new ImGateway(kit.deps);
  await gateway.start();
  expect(kit.pool.acquired).toEqual(["s-1"]);
});

test("createPairing：渠道 / 工作区不存在抛 not_found，待用码满了抛 ImPairingError", async () => {
  const s = await setup();
  expect(() => s.gateway.createPairing("nope", s.workspaceId)).toThrow(
    ImGatewayError,
  );
  expect(() => s.gateway.createPairing(s.channelId, "nope")).toThrow(
    /工作区不存在/,
  );
  for (let i = 0; i < 3; i += 1)
    s.gateway.createPairing(s.channelId, s.workspaceId);
  expect(() => s.gateway.createPairing(s.channelId, s.workspaceId)).toThrow(
    ImPairingError,
  );
});

// ---- 去重 ----

test("同一 msgId 只处理一次", async () => {
  const s = await setup();
  const chat = peerChat(s);
  s.kit.library.put(viewOf({ id: "s-1", workspaceId: s.workspaceId }));
  s.kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const m = inbound(s.channelId, "peer-1", "你好");
  s.adapter.message(m);
  s.adapter.message(m);
  await flushTwice();
  expect(s.kit.pool.sentMessages).toHaveLength(1);
});

// ---- 普通消息 ----

test("普通消息：交给 ChatOps（新建会话、发消息），出错时回一句", async () => {
  const s = await setup();
  peerChat(s);
  s.kit.pool.sendError = null;
  s.adapter.message(inbound(s.channelId, "peer-1", "你好"));
  await flushTwice();
  expect(s.kit.pool.sentMessages).toEqual([
    { id: "created-1", text: "你好", paths: [] },
  ]);
});

test("handle 抛错时回「处理消息时出错了，稍后再试」", async () => {
  const s = await setup();
  peerChat(s);
  // 让工作区服务抛错，模拟处理链里冒出来的异常
  s.kit.workspaces.list = () => {
    throw new Error("库坏了");
  };
  s.adapter.message(inbound(s.channelId, "peer-1", "/ws"));
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual(["处理消息时出错了，稍后再试"]);
  expect(s.kit.logs.some((l) => l.includes("IM 处理消息失败"))).toBe(true);
});

test("聊天已被删：入队的消息丢掉", async () => {
  const s = await setup();
  const chat = peerChat(s);
  s.adapter.message(inbound(s.channelId, "peer-1", "第一条"));
  s.kit.store.deleteChat(chat.id);
  await flushTwice();
  expect(s.kit.pool.sentMessages).toEqual([]);
});

// ---- 串行 ----

test("同一聊天的消息串行：前一条的附件卡住时后一条等着", async () => {
  const s = await setup();
  const chat = peerChat(s);
  s.kit.library.put(viewOf({ id: "s-1", workspaceId: s.workspaceId }));
  s.kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const slow = slowAttachment("慢.bin");

  s.adapter.message(inbound(s.channelId, "peer-1", "带附件", [slow.att]));
  s.adapter.message(inbound(s.channelId, "peer-1", "第二条"));
  await flushTwice();
  expect(s.kit.pool.sentMessages).toEqual([]);

  slow.release();
  await flushTwice();
  expect(s.kit.pool.sentMessages.map((m) => m.text)).toEqual([
    "带附件",
    "第二条",
  ]);
});

test("不同聊天互不阻塞", async () => {
  const s = await setup();
  const a = peerChat(s, "peer-a");
  const b = peerChat(s, "peer-b");
  s.kit.library.put(viewOf({ id: "s-a", workspaceId: s.workspaceId }));
  s.kit.library.put(viewOf({ id: "s-b", workspaceId: s.workspaceId }));
  s.kit.store.setBinding(a.id, { sessionId: "s-a" });
  s.kit.store.setBinding(b.id, { sessionId: "s-b" });
  const slow = slowAttachment("慢.bin");

  s.adapter.message(inbound(s.channelId, "peer-a", "带附件", [slow.att]));
  s.adapter.message(inbound(s.channelId, "peer-b", "你好"));
  await flushTwice();
  expect(s.kit.pool.sentMessages.map((m) => m.id)).toEqual(["s-b"]);

  slow.release();
  await flushTwice();
  expect(s.kit.pool.sentMessages.map((m) => m.id)).toEqual(["s-b", "s-a"]);
});

// ---- 按钮 ----

test("按钮点击：走串行队列、ack 总被调用；没有聊天的点击也 ack", async () => {
  const s = await setup();
  const chat = peerChat(s);
  s.kit.library.put(viewOf({ id: "s-1", workspaceId: s.workspaceId }));
  s.kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const entry = new FakeEntry();
  entry.prompts = [
    {
      promptId: "p1",
      source: "approval",
      title: "允许吗",
      options: [{ id: "allow", label: "仅此次通过" }],
      expiresAt: NOW_ISO,
    },
  ];
  s.kit.pool.entries.set("s-1", entry);
  // 渠道重起会给有 sessionId 的聊天恢复连接件
  await s.gateway.reload(s.channelId);
  await flushTwice();

  const ok = action(s.channelId, "peer-1", "p1:allow");
  s.adapter.action(ok);
  await flushTwice();
  expect(ok.acks).toBe(1);

  // 失效的按钮同样要 ack
  const stale = action(s.channelId, "peer-1", "nope:allow");
  s.adapter.action(stale);
  await flushTwice();
  expect(stale.acks).toBe(1);

  const unknown = action(s.channelId, "no-such-peer", "p1:allow");
  s.adapter.action(unknown);
  await flushTwice();
  expect(unknown.acks).toBe(1);
});

test("按钮的 ack 抛错也被吞掉", async () => {
  const s = await setup();
  const bad = {
    channelId: s.channelId,
    peerId: "no-such-peer",
    value: "x",
    async ack(): Promise<void> {
      throw new Error("平台炸了");
    },
  };
  s.adapter.action(bad);
  await flushTwice();
  expect(s.kit.logs.some((l) => l.includes("IM 应答按钮失败"))).toBe(true);
});

// ---- 其他会话的动静 ----

const setSession = (s: Setup, over: Parameters<typeof viewOf>[0]) => {
  const view = viewOf(over);
  s.kit.library.put(view);
  return view;
};

test("其他会话的动静：blocked / done / error 各提示一行", async () => {
  const s = await setup();
  peerChat(s);
  setSession(s, {
    id: "s-1",
    workspaceId: s.workspaceId,
    title: "重构登录",
    no: "#0042",
    status: "blocked",
  });
  s.kit.feed.emit({
    type: "session.updated",
    data: {
      session: setSession(s, {
        id: "s-2",
        workspaceId: s.workspaceId,
        title: "每日资讯",
        no: "#0057",
        unreadResult: true,
      }),
    },
  });
  s.kit.feed.emit({
    type: "session.updated",
    data: {
      session: setSession(s, {
        id: "s-3",
        workspaceId: s.workspaceId,
        title: "出错的",
        no: "#0058",
        unreadError: true,
      }),
    },
  });
  s.kit.feed.emit({
    type: "session.added",
    data: {
      session: setSession(s, {
        id: "s-4",
        workspaceId: s.workspaceId,
        title: "新的",
        no: "#0059",
        status: "blocked",
      }),
    },
  });
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([
    "「每日资讯」完成了  →  /switch 57",
    "「出错的」出错了  →  /switch 58",
    "「新的」在等你处理  →  /switch 59",
  ]);
});

test("其他会话：同一状态不重复；清掉后再出现会再发", async () => {
  const s = await setup();
  peerChat(s);
  const blocked = () =>
    setSession(s, {
      id: "s-1",
      workspaceId: s.workspaceId,
      title: "一",
      no: "#0001",
      status: "blocked",
    });
  s.kit.feed.emit({ type: "session.updated", data: { session: blocked() } });
  s.kit.feed.emit({ type: "session.updated", data: { session: blocked() } });
  await flushTwice();
  expect(textsOf(s.adapter)).toHaveLength(1);

  // 回到运行态：记录清掉
  s.kit.feed.emit({
    type: "session.updated",
    data: {
      session: setSession(s, {
        id: "s-1",
        workspaceId: s.workspaceId,
        title: "一",
        no: "#0001",
        status: "running",
      }),
    },
  });
  await flushTwice();
  expect(textsOf(s.adapter)).toHaveLength(1);

  s.kit.feed.emit({ type: "session.updated", data: { session: blocked() } });
  await flushTwice();
  expect(textsOf(s.adapter)).toHaveLength(2);
});

test("其他会话：当前连着的会话不提示，别的工作区的聊天不收", async () => {
  const s = await setup();
  const chat = peerChat(s);
  const other = s.kit.workspaces.add("别的工作区");
  const stranger = chatOf(s.kit, s.channelId, "peer-2", other);
  s.kit.store.setBinding(chat.id, { sessionId: "s-1" });
  setSession(s, {
    id: "s-1",
    workspaceId: s.workspaceId,
    title: "一",
    no: "#0001",
    status: "blocked",
  });
  // 渠道重起会给有 sessionId 的聊天恢复连接件，当前会话就是 s-1
  await s.gateway.reload(s.channelId);
  await flushTwice();
  s.kit.feed.emit({
    type: "session.updated",
    data: {
      session: setSession(s, {
        id: "s-1",
        workspaceId: s.workspaceId,
        title: "一",
        no: "#0001",
        status: "blocked",
      }),
    },
  });
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([]);

  // 别的工作区的会话：只发给绑在那个工作区的聊天（同一个渠道，所以看 peerId）
  s.kit.feed.emit({
    type: "session.updated",
    data: {
      session: setSession(s, {
        id: "s-x",
        workspaceId: other,
        title: "别处",
        no: "#0009",
        status: "blocked",
      }),
    },
  });
  await flushTwice();
  expect(stranger.workspaceId).toBe(other);
  expect(s.adapter.sent.map((x) => x.peerId)).toEqual(["peer-2"]);
  expect(textsOf(s.adapter)).toEqual(["「别处」在等你处理  →  /switch 9"]);
});

test("session.removed 清掉记录：同一会话再出现会再提示", async () => {
  const s = await setup();
  peerChat(s);
  const view = setSession(s, {
    id: "s-1",
    workspaceId: s.workspaceId,
    title: "一",
    no: "#0001",
    status: "blocked",
  });
  s.kit.feed.emit({ type: "session.updated", data: { session: view } });
  await flushTwice();
  expect(textsOf(s.adapter)).toHaveLength(1);

  s.kit.feed.emit({ type: "session.removed", data: { id: "s-1" } });
  s.kit.feed.emit({ type: "session.updated", data: { session: view } });
  await flushTwice();
  expect(textsOf(s.adapter)).toHaveLength(2);
});

test("其他会话：启动前就有的标记不算新动静；已归档的不提示", async () => {
  const s = await setup({ start: false });
  peerChat(s);
  // 重启前这个会话就带着「新结果」标记：之后它因为改名之类再触发更新，不该被当成刚完成
  const old = setSession(s, {
    id: "s-old",
    workspaceId: s.workspaceId,
    title: "旧的",
    no: "#0001",
    unreadResult: true,
  });
  await s.gateway.start();
  s.kit.feed.emit({ type: "session.updated", data: { session: old } });
  // 归档的会话带着标记也不提示
  s.kit.feed.emit({
    type: "session.updated",
    data: {
      session: setSession(s, {
        id: "s-arch",
        workspaceId: s.workspaceId,
        title: "归档的",
        no: "#0002",
        unreadResult: true,
        lifecycle: "archived",
      }),
    },
  });
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([]);
});

test("其他会话：先在当前会话里出了结果，切走之后再更新也不补发", async () => {
  const s = await setup();
  const chat = peerChat(s);
  s.kit.store.setBinding(chat.id, { sessionId: "s-1" });
  const view = () =>
    setSession(s, {
      id: "s-1",
      workspaceId: s.workspaceId,
      title: "一",
      no: "#0001",
      unreadResult: true,
    });
  view();
  await s.gateway.reload(s.channelId);
  await flushTwice();
  // 当前会话跑完：不提示，但这个 kind 已经记下了
  s.kit.feed.emit({ type: "session.updated", data: { session: view() } });
  // 用户切到别的会话之后它再触发更新（比如改名）：不是新动静
  s.kit.store.setBinding(chat.id, { sessionId: null });
  s.gateway.dropChat(chat.id);
  s.kit.feed.emit({ type: "session.updated", data: { session: view() } });
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([]);
});

// ---- 定时任务 ----

const run = (over: Partial<TaskRun> = {}): TaskRun => ({
  id: "run-1",
  taskId: "task-1",
  trigger: "schedule",
  dueAt: NOW_ISO,
  startedAt: NOW_ISO,
  endedAt: NOW_ISO,
  status: "succeeded",
  sessionId: null,
  exitCode: null,
  logPath: null,
  summary: "",
  denials: [],
  ...over,
});

const taskOf = (
  workspaceId: string,
  over: { notify?: "failure" | "done" | "none" } = {},
): TaskRecord =>
  sessionTask("每日资讯", {
    workspaceId,
    notify: over.notify ?? "done",
  }) as TaskRecord;

test("taskRan：notify 三档 × 状态的映射走真的 taskPushKind，body 追加", async () => {
  const s = await setup();
  peerChat(s);
  const ws = s.workspaceId;
  const cases: { task: TaskRecord; run: TaskRun; kind: TaskPushKind | null }[] =
    [
      { task: taskOf(ws, { notify: "done" }), run: run(), kind: "task_done" },
      {
        task: taskOf(ws, { notify: "failure" }),
        run: run({ status: "failed" }),
        kind: "task_failed",
      },
      { task: taskOf(ws, { notify: "none" }), run: run(), kind: null },
      {
        task: taskOf(ws, { notify: "done" }),
        run: run({ denials: [{ kind: "tool", summary: "被拒" }] as never }),
        kind: "task_denied",
      },
    ];
  for (const c of cases) {
    const expected = taskPushKind(c.task, c.run);
    expect(expected).toBe(c.kind);
    if (expected === null) continue;
    s.gateway.taskRan(c.task, c.run);
  }
  await flushTwice();
  // 会话任务的正文是运行摘要（这里为空），脚本任务才有退出码
  expect(textsOf(s.adapter)).toEqual([
    "任务「每日资讯」完成了",
    "任务「每日资讯」失败了",
    "任务「每日资讯」运行时有操作被拒绝",
  ]);
});

test("taskRan：会话任务的回复开头作为 body", async () => {
  const s = await setup();
  peerChat(s);
  const task = taskOf(s.workspaceId);
  const r = run({ summary: "今天的资讯有三条" });
  s.gateway.taskRan(task, r);
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([
    `任务「每日资讯」完成了：${taskPushBody(task, r)}`,
  ]);
});

test("taskRan：脚本任务没有工作区不发；别的工作区的聊天不收", async () => {
  const s = await setup();
  peerChat(s);
  // 没绑工作区的聊天是 chatsOfWorkspace(null) 的邻居：脚本任务不得漏给它
  const unbound = chatOf(s.kit, s.channelId, "peer-2", s.workspaceId);
  s.kit.store.setBinding(unbound.id, { workspaceId: null });
  const script = scriptTask("备份", { workspaceId: null }) as TaskRecord;
  expect(script.workspaceId).toBeNull();
  s.gateway.taskRan(script, run({ status: "failed", exitCode: 1 }));
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([]);

  const elsewhere = sessionTask("别的任务", {
    workspaceId: "ws-elsewhere",
    notify: "done",
  }) as TaskRecord;
  s.gateway.taskRan(elsewhere, run());
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([]);
});

test("taskRan：交付型的脚本任务，IM 通知行带输出全文（最多 1000 字符）", async () => {
  const s = await setup();
  peerChat(s);
  const task = scriptTask("天气", {
    workspaceId: s.workspaceId,
    notify: "done",
  }) as TaskRecord;
  const delivered = {
    ...task,
    spec: {
      ...(task.spec as ScriptSpec),
      deliver: { sessionId: "sess-1", mode: "notice" as const },
    },
  } as TaskRecord;
  s.gateway.taskRan(delivered, run({ summary: "明天晴，12 度", exitCode: 0 }));
  await flushTwice();
  expect(textsOf(s.adapter)).toEqual([`任务「天气」完成了：明天晴，12 度`]);

  const long = "x".repeat(1200);
  s.gateway.taskRan(delivered, run({ summary: long, exitCode: 0 }));
  await flushTwice();
  expect(textsOf(s.adapter)[1]).toBe(`任务「天气」完成了：${"x".repeat(1000)}`);

  // 失败时交付不发生，照旧是退出码
  s.gateway.taskRan(
    delivered,
    run({ status: "failed", summary: "boom", exitCode: 1 }),
  );
  await flushTwice();
  expect(textsOf(s.adapter)[2]).toBe("任务「天气」失败了：exit code 1");
});

// ---- 渠道 ----

test("start：并行启动 enabled 的渠道，一个失败不影响别的", async () => {
  const kit = imKit();
  const good = kit.channel("qq", "好");
  const bad = kit.channel("dingtalk", "坏");
  const off = kit.channel("qq", "停用");
  kit.store.updateChannel(off.id, { enabled: false });
  const goodAdapter = new FakeAdapter();
  const badAdapter = new FakeAdapter();
  badAdapter.startError = new Error("凭据不对");
  kit.adapters.set(good.id, goodAdapter);
  kit.adapters.set(bad.id, badAdapter);
  const gateway = new ImGateway(kit.deps);

  await gateway.start();
  expect(goodAdapter.started).toBe(1);
  expect(badAdapter.started).toBe(1);
  expect(gateway.statusOf(good.id)).toEqual({ state: "running" });
  expect(gateway.statusOf(bad.id)).toEqual({
    state: "error",
    error: "凭据不对",
  });
  expect(gateway.statusOf(off.id)).toEqual({ state: "stopped" });
  expect(kit.logs.some((l) => l.includes("IM 渠道启动失败"))).toBe(true);
});

test("start 并行启动渠道：一个渠道的 start 可以等另一个渠道也起来", async () => {
  const kit = imKit();
  const a = kit.channel("qq", "甲");
  const b = kit.channel("dingtalk", "乙");
  let started = 0;
  let both: () => void = () => {};
  const all = new Promise<void>((r) => {
    both = r;
  });
  const make = () => {
    const adapter = new FakeAdapter();
    adapter.start = async (on) => {
      adapter.on = on;
      started += 1;
      if (started === 2) both();
      await all;
    };
    return adapter;
  };
  kit.adapters.set(a.id, make());
  kit.adapters.set(b.id, make());

  const gateway = new ImGateway(kit.deps);
  const timeout = new Promise<"timeout">((r) =>
    setTimeout(() => r("timeout"), 1000),
  );
  expect(await Promise.race([gateway.start().then(() => "ok"), timeout])).toBe(
    "ok",
  );
  expect(gateway.statusOf(a.id)).toEqual({ state: "running" });
  expect(gateway.statusOf(b.id)).toEqual({ state: "running" });
});

test("createAdapter 抛错（不认识的平台等）也落到 error", async () => {
  const kit = imKit();
  const channel = kit.channel();
  const gateway = new ImGateway({
    ...kit.deps,
    createAdapter: () => {
      throw new Error("没有这个平台的适配器");
    },
  });
  await gateway.start();
  expect(gateway.statusOf(channel.id)).toEqual({
    state: "error",
    error: "没有这个平台的适配器",
  });
});

test("reload：换凭据重起、停用、删除", async () => {
  const s = await setup();
  const seen: Record<string, string>[] = [];
  const gateway = new ImGateway({
    ...s.kit.deps,
    createAdapter: (_channel, credentials) => {
      seen.push(credentials);
      return s.adapter;
    },
  });
  await gateway.start();
  expect(seen).toEqual([{ appId: "1" }]);

  s.kit.store.updateChannel(s.channelId, {
    credentials: { appId: "2", appSecret: "s" },
  });
  await gateway.reload(s.channelId);
  expect(seen.at(-1)).toEqual({ appId: "2", appSecret: "s" });
  expect(gateway.statusOf(s.channelId)).toEqual({ state: "running" });

  s.kit.store.updateChannel(s.channelId, { enabled: false });
  await gateway.reload(s.channelId);
  expect(gateway.statusOf(s.channelId)).toEqual({ state: "stopped" });
  expect(s.adapter.stopped).toBe(2);

  s.kit.store.updateChannel(s.channelId, { enabled: true });
  await gateway.reload(s.channelId);
  expect(gateway.statusOf(s.channelId)).toEqual({ state: "running" });

  s.kit.store.deleteChannel(s.channelId);
  await gateway.reload(s.channelId);
  expect(gateway.statusOf(s.channelId)).toEqual({ state: "stopped" });
});

test("reload 连带停掉这个渠道的连接件", async () => {
  const s = await setup();
  const chat = peerChat(s);
  setSession(s, { id: "s-1", workspaceId: s.workspaceId, title: "一" });
  s.kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await s.gateway.reload(s.channelId);
  await flushTwice();
  // reload 之后按最新凭据重起，并恢复连接件
  expect(s.kit.pool.acquired).toEqual(["s-1"]);
});

test("stop：退订 feed、对每个适配器 stop、吞异常，之后入站被丢", async () => {
  const s = await setup();
  peerChat(s);
  expect(s.kit.feed.size).toBe(1);
  const spy = vi
    .spyOn(s.adapter, "stop")
    .mockRejectedValue(new Error("停不了"));

  await s.gateway.stop();
  expect(s.kit.feed.size).toBe(0);
  expect(spy).toHaveBeenCalled();
  expect(s.kit.logs.some((l) => l.includes("IM 适配器停止失败"))).toBe(true);

  s.adapter.message(inbound(s.channelId, "peer-1", "你好"));
  await flushTwice();
  // 一条都不再处理：既不发消息，也不建会话、不改绑定
  expect(s.kit.pool.sentMessages).toEqual([]);
  expect(s.kit.pool.created).toEqual([]);
  expect(s.kit.store.getChat(s.channelId, "peer-1")?.lastInboundAt).toBeNull();
});

test("stop 之后按钮也只 ack，不再处理", async () => {
  const s = await setup();
  peerChat(s);
  await s.gateway.stop();
  const a = action(s.channelId, "peer-1", "p1:allow");
  s.adapter.action(a);
  await flushTwice();
  expect(a.acks).toBe(1);
  expect(textsOf(s.adapter)).toEqual([]);
});

test("dropChat 释放连接件", async () => {
  const s = await setup();
  const chat = peerChat(s);
  setSession(s, { id: "s-1", workspaceId: s.workspaceId, title: "一" });
  s.kit.store.setBinding(chat.id, { sessionId: "s-1" });
  await s.gateway.reload(s.channelId);
  s.gateway.dropChat(chat.id);
  // 释放后再点按钮：没有连接件，回失效
  const a = action(s.channelId, "peer-1", "p1:allow");
  s.adapter.action(a);
  await flushTwice();
  expect(a.acks).toBe(1);
  expect(textsOf(s.adapter)).toEqual(["这个选择已经失效或已被处理"]);
});

// ---- 记账 ----

test("send 返回 blocked / ok 时 chat.proactive 跟着变，同值不重复写库", async () => {
  const s = await setup();
  peerChat(s);
  const spy = vi.spyOn(s.kit.store, "setProactive");
  s.adapter.result = "blocked";
  s.adapter.message(inbound(s.channelId, "peer-1", "/help"));
  await flushTwice();
  expect(s.kit.store.getChat(s.channelId, "peer-1")?.proactive).toBe("blocked");
  expect(spy).toHaveBeenCalledTimes(1);

  s.adapter.message(inbound(s.channelId, "peer-1", "/help"));
  await flushTwice();
  expect(spy).toHaveBeenCalledTimes(1);

  s.adapter.result = "ok";
  s.adapter.message(inbound(s.channelId, "peer-1", "/help"));
  await flushTwice();
  expect(s.kit.store.getChat(s.channelId, "peer-1")?.proactive).toBe("ok");
  expect(spy).toHaveBeenCalledTimes(2);
});

// ---- 附件（经网关走一遍完整链路） ----

test("附件：保存成功后带路径发出", async () => {
  const s = await setup();
  const chat = peerChat(s);
  setSession(s, { id: "s-1", workspaceId: s.workspaceId, title: "一" });
  s.kit.store.setBinding(chat.id, { sessionId: "s-1" });
  s.adapter.message(
    inbound(s.channelId, "peer-1", "收下", [attachment("图.png")]),
  );
  await flushTwice();
  expect(s.kit.pool.sentMessages).toEqual([
    { id: "s-1", text: "收下", paths: ["./2026-01-01/图.png"] },
  ]);
});
