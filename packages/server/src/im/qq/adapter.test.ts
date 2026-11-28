// QQ 适配器：连接生命周期、入站归一、被动名额与主动消息降级、流式、打字态（docs/model/im.md §8、§11）。
// 假 bot 只实现 QqBotLike 的几个成员；唯一允许的类型转换在 fakeBot() 里，测试不起任何真实连接。
import type {
  InlineKeyboard,
  InteractionEvent,
  Logger,
  QQBotInboundMessage,
} from "@tencent-connect/qqbot-nodejs";
import { ApiError } from "@tencent-connect/qqbot-nodejs";
import { afterEach, expect, test, vi } from "vitest";
import {
  createQqAdapter,
  type QqAdapterOptions,
  type QqBotLike,
} from "./adapter.js";

const CHANNEL = "ch-1";
const PEER = "user-openid";
const MSG = "msg-1";

/** 可以手动结算的 Promise。 */
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((ok, bad) => {
    resolve = ok;
    reject = bad;
  });
  return { promise, resolve, reject };
}

interface FakeStream {
  update: ReturnType<typeof vi.fn>;
  complete: ReturnType<typeof vi.fn>;
}

/** 假 bot：监听器记下来手动触发；start 的 Promise 由测试控制；stop 会结算它（与真 SDK 一致）。 */
interface FakeBot {
  connectionState: QqBotLike["connectionState"];
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  sendTyping: ReturnType<typeof vi.fn>;
  acknowledgeInteraction: ReturnType<typeof vi.fn>;
  uploadMedia: ReturnType<typeof vi.fn>;
  openStream: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  asBot(): QqBotLike;
  /** 结算 start 的那个长跑 Promise。 */
  run: ReturnType<typeof deferred<void>>;
  /** 收到的流式会话。 */
  streams: FakeStream[];
  emit(name: string, ...args: unknown[]): void;
  /** 推一次连接成功（SDK 会先改 connectionState 再发事件）。 */
  connect(): void;
}

function fakeBot(): FakeBot {
  const run = deferred();
  const handlers = new Map<string, ((...args: never[]) => void)[]>();
  const streams: FakeStream[] = [];
  const bot: FakeBot = {
    connectionState: "idle",
    start: vi.fn(() => run.promise),
    stop: vi.fn(() => run.resolve()),
    send: vi.fn(async (_opts: unknown) => ({ id: "sent", timestamp: 0 })),
    sendTyping: vi.fn(async () => ({})),
    acknowledgeInteraction: vi.fn(async (..._args: unknown[]) => {}),
    uploadMedia: vi.fn(async (_opts: unknown) => ({
      file_uuid: "u",
      file_info: "file-info",
      ttl: 1,
    })),
    openStream: vi.fn((_opts: unknown) => {
      const stream = {
        update: vi.fn(async () => {}),
        complete: vi.fn(async () => undefined),
      };
      streams.push(stream);
      return stream;
    }),
    on: vi.fn((name: string, handler: (...args: never[]) => void) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return bot;
    }),
    asBot: () => bot as unknown as QqBotLike,
    run,
    streams,
    emit: (name, ...args) => {
      for (const h of handlers.get(name) ?? []) h(...(args as never[]));
    },
    connect: () => {
      bot.connectionState = "connected";
      bot.emit("connection", "connected", "connecting");
    },
  };
  return bot;
}

type Bot = FakeBot;

const logs: string[] = [];

const setup = (over: Partial<QqAdapterOptions> = {}) => {
  const bot = fakeBot();
  const captured: { logger: Logger | null } = { logger: null };
  const adapter = createQqAdapter({
    channelId: CHANNEL,
    credentials: { appId: "app-id", appSecret: "app-secret" },
    log: {
      info: (m) => logs.push(`info ${m}`),
      warn: (m) => logs.push(`warn ${m}`),
    },
    createBot: ({ logger }) => {
      captured.logger = logger;
      return bot.asBot();
    },
    ...over,
  });
  return { bot, adapter, captured };
};

/** 起适配器并让它连上（start 在 connected 事件之后才返回）。 */
async function connected(over: Partial<QqAdapterOptions> = {}): Promise<{
  bot: Bot;
  adapter: ReturnType<typeof createQqAdapter>;
  on: { message: ReturnType<typeof vi.fn>; action: ReturnType<typeof vi.fn> };
}> {
  const { bot, adapter } = setup(over);
  const on = { message: vi.fn(), action: vi.fn() };
  const started = adapter.start(on);
  bot.connect();
  await started;
  return { bot, adapter, on };
}

afterEach(() => {
  vi.useRealTimers();
  logs.length = 0;
});

// ---- 入站数据 ----

const c2cOf = (
  over: {
    id?: string;
    peer?: string;
    text?: string;
    kind?: QQBotInboundMessage["kind"];
    attachments?: QQBotInboundMessage["attachments"];
  } = {},
): QQBotInboundMessage => {
  const id = over.id ?? MSG;
  const peer = over.peer ?? PEER;
  const content = over.text ?? "你好";
  return {
    rawEventType: "C2C_MESSAGE_CREATE",
    kind: over.kind ?? "c2c",
    senderId: peer,
    author: { id: peer },
    content,
    messageId: id,
    timestamp: "0",
    replyTarget: { scope: "c2c", targetId: peer, msgId: id },
    raw: {
      id,
      content,
      timestamp: "0",
      author: { user_openid: peer },
    },
    ...(over.attachments === undefined
      ? {}
      : { attachments: over.attachments }),
  };
};

const interactionOf = (
  over: {
    id?: string;
    user?: string | undefined;
    group?: string;
    button?: string | undefined;
  } = {},
): InteractionEvent => ({
  id: over.id ?? "inter-1",
  type: 11,
  version: 1,
  ...(over.user === undefined ? {} : { user_openid: over.user }),
  ...(over.group === undefined ? {} : { group_openid: over.group }),
  data: {
    type: 11,
    resolved: {
      ...(over.button === undefined ? {} : { button_data: over.button }),
    },
  },
});

/** 适配器发给 bot.send 的参数。 */
const sentOf = (bot: Bot) =>
  bot.send.mock.calls.map(
    ([opts]) =>
      opts as {
        target: { scope: string; targetId: string; msgId?: string };
        content?: string;
        msgType?: number;
        keyboard?: InlineKeyboard;
        media?: { file_info: string };
        extra?: Record<string, unknown>;
      },
  );

// ---- start ----

test("连上之后 start 返回，之后 running 结算不抛", async () => {
  const { bot, adapter } = setup();
  const started = adapter.start({ message: vi.fn(), action: vi.fn() });
  bot.connect();
  await expect(started).resolves.toBeUndefined();
  bot.run.reject(new Error("远端关闭"));
  await new Promise((r) => setImmediate(r));
  expect(logs.some((l) => l.startsWith("warn QQ 连接已断开"))).toBe(true);
});

test("bot.start() 提前 reject：start 抛同一个错误（信息原样）", async () => {
  const { bot, adapter } = setup();
  const boom = new Error("凭据无效：appSecret 不对");
  const started = adapter.start({ message: vi.fn(), action: vi.fn() });
  bot.run.reject(boom);
  await expect(started).rejects.toBe(boom);
});

test("bot.start() 提前正常 resolve：抛「连接已关闭」", async () => {
  const { bot, adapter } = setup();
  const started = adapter.start({ message: vi.fn(), action: vi.fn() });
  bot.run.resolve();
  await expect(started).rejects.toThrow("连接已关闭");
});

test("30 秒没连上：停掉 bot 并抛超时", async () => {
  vi.useFakeTimers();
  const { bot, adapter } = setup();
  const started = adapter.start({ message: vi.fn(), action: vi.fn() });
  const settled = expect(started).rejects.toThrow("连接 QQ 平台超时");
  await vi.advanceTimersByTimeAsync(30_000);
  await settled;
  expect(bot.stop).toHaveBeenCalledTimes(1);
});

test("29 秒连上不算超时", async () => {
  vi.useFakeTimers();
  const { bot, adapter } = setup();
  const started = adapter.start({ message: vi.fn(), action: vi.fn() });
  await vi.advanceTimersByTimeAsync(29_000);
  bot.connect();
  await expect(started).resolves.toBeUndefined();
});

test("createBot 已经 connected：不用等事件就返回", async () => {
  const { bot, adapter } = setup();
  bot.connectionState = "connected";
  await expect(
    adapter.start({ message: vi.fn(), action: vi.fn() }),
  ).resolves.toBeUndefined();
});

test("SDK 的 logger 只转发 warn / error，丢掉 info 与 debug", async () => {
  const { bot, adapter, captured } = setup();
  const started = adapter.start({ message: vi.fn(), action: vi.fn() });
  bot.connect();
  await started;
  const sdk = captured.logger as Logger;
  sdk.info("每个请求都打");
  sdk.debug?.("带请求体");
  sdk.warn?.("要看的警告");
  sdk.error("要看的错误");
  expect(logs).toEqual(["warn 要看的警告", "warn 要看的错误"]);
});

// ---- 入站消息 ----

test("只处理 c2c：群与频道消息忽略", async () => {
  const { bot, on } = await connected();
  bot.emit("message", null, c2cOf({ kind: "group" }));
  bot.emit("message", null, c2cOf({ kind: "guild" }));
  expect(on.message).not.toHaveBeenCalled();
});

test("c2c 先锚定再回调：回调里立刻发消息走的是这条入站消息的被动回复", async () => {
  const { bot, adapter, on } = await connected();
  let result: string | null = null;
  on.message.mockImplementation(() => {
    void adapter.send(PEER, { kind: "text", text: "在的" }).then((r) => {
      result = r;
    });
  });
  bot.emit("message", null, c2cOf());
  await vi.waitFor(() => expect(result).toBe("ok"));
  const sent = sentOf(bot)[0];
  expect(sent?.target).toEqual({ scope: "c2c", targetId: PEER, msgId: MSG });
  expect(sent?.extra).toEqual({ msg_seq: 1 });
});

test("入站归一：channelId / peerId / msgId / 文字", async () => {
  const { bot, on } = await connected();
  bot.emit("message", null, c2cOf({ id: "m9", text: "帮我看看" }));
  expect(on.message).toHaveBeenCalledWith({
    channelId: CHANNEL,
    peerId: PEER,
    msgId: "m9",
    text: "帮我看看",
    attachments: [],
  });
});

test("未配对对端也锚定：回调不做事，事后再发仍是同一锚点的被动回复", async () => {
  const { bot, adapter, on } = await connected();
  // 网关对未配对的对端不会建会话，也不发任何东西
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf({ id: "unpaired-msg" }));
  await adapter.send(PEER, { kind: "text", text: "配对成功" });
  expect(sentOf(bot)[0]?.target.msgId).toBe("unpaired-msg");
});

test("附件字段映射：name 用 filename、缺了用 URL 末段、兜底 attachment；open 走下载", async () => {
  const fetchFn = vi.fn(async () => new Response("bytes", { status: 200 }));
  const { bot, on } = await connected({
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  bot.emit(
    "message",
    null,
    c2cOf({
      attachments: [
        {
          content_type: "image/png",
          url: "https://multimedia.nt.qq.com.cn/download?fileid=1",
          filename: "图.png",
          size: 12,
        },
        {
          content_type: "file/pdf",
          url: "https://multimedia.nt.qq.com.cn/file/report.pdf?sig=1",
        },
        { content_type: "file/bin", url: "https://gchat.qpic.cn/" },
      ],
    }),
  );
  const inbound = on.message.mock.calls[0]?.[0] as {
    attachments: {
      name: string;
      mime?: string;
      size?: number;
      open(): Promise<unknown>;
    }[];
  };
  expect(inbound.attachments.map((a) => a.name)).toEqual([
    "图.png",
    "report.pdf",
    "attachment",
  ]);
  expect(inbound.attachments[0]?.mime).toBe("image/png");
  expect(inbound.attachments[0]?.size).toBe(12);
  await inbound.attachments[0]?.open();
  expect(fetchFn).toHaveBeenCalledTimes(1);
  const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
  expect(String(url)).toBe("https://multimedia.nt.qq.com.cn/download?fileid=1");
  expect(init.redirect).toBe("error");
  expect(init.signal).toBeInstanceOf(AbortSignal);
});

test("语音附件：有 wav 与转写 → voice.wav / audio/wav / 标记 + open 走 wav 地址", async () => {
  const fetchFn = vi.fn(async () => new Response("bytes", { status: 200 }));
  const { bot, on } = await connected({
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  bot.emit(
    "message",
    null,
    c2cOf({
      text: "",
      attachments: [
        {
          content_type: "voice",
          url: "https://multimedia.nt.qq.com.cn/download?fileid=silk",
          voice_wav_url: "https://multimedia.nt.qq.com.cn/download?fileid=wav",
          asr_refer_text: "明天下午三点开会",
          size: 34,
        },
      ],
    }),
  );
  const inbound = on.message.mock.calls[0]?.[0] as {
    text: string;
    attachments: {
      name: string;
      mime?: string;
      size?: number;
      voice?: { transcript: string };
      open(): Promise<unknown>;
    }[];
  };
  expect(inbound.text).toBe("");
  const att = inbound.attachments[0];
  expect(att?.name).toBe("voice.wav");
  expect(att?.mime).toBe("audio/wav");
  expect(att?.size).toBe(34);
  expect(att?.voice).toEqual({ transcript: "明天下午三点开会" });
  await att?.open();
  const [url] = fetchFn.mock.calls[0] as unknown as [string];
  expect(String(url)).toBe(
    "https://multimedia.nt.qq.com.cn/download?fileid=wav",
  );
});

test("语音附件：没有 wav 就下 url（voice.silk / audio/silk），没有转写是空串", async () => {
  const fetchFn = vi.fn(async () => new Response("bytes", { status: 200 }));
  const { bot, on } = await connected({
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  bot.emit(
    "message",
    null,
    c2cOf({
      text: "",
      attachments: [
        {
          content_type: "voice",
          url: "https://multimedia.nt.qq.com.cn/download?fileid=silk",
        },
      ],
    }),
  );
  const inbound = on.message.mock.calls[0]?.[0] as {
    attachments: {
      name: string;
      mime?: string;
      voice?: { transcript: string };
      open(): Promise<unknown>;
    }[];
  };
  const att = inbound.attachments[0];
  expect(att?.name).toBe("voice.silk");
  expect(att?.mime).toBe("audio/silk");
  expect(att?.voice).toEqual({ transcript: "" });
  await att?.open();
  const [url] = fetchFn.mock.calls[0] as unknown as [string];
  expect(String(url)).toBe(
    "https://multimedia.nt.qq.com.cn/download?fileid=silk",
  );
});

// ---- 入站按钮点击 ----

test("私聊点击：on.action 带 peerId 与 button_data，ack() 应答平台", async () => {
  const { bot, on } = await connected();
  bot.emit(
    "interaction",
    null,
    interactionOf({ user: PEER, button: "p1:allow" }),
  );
  expect(on.action).toHaveBeenCalledTimes(1);
  const action = on.action.mock.calls[0]?.[0] as {
    channelId: string;
    peerId: string;
    value: string;
    ack(): Promise<void>;
  };
  expect(action.channelId).toBe(CHANNEL);
  expect(action.peerId).toBe(PEER);
  expect(action.value).toBe("p1:allow");
  await action.ack();
  expect(bot.acknowledgeInteraction).toHaveBeenCalledWith("inter-1", 0);
});

test("群里的点击：只应答、不回调", async () => {
  const { bot, on } = await connected();
  bot.emit(
    "interaction",
    null,
    interactionOf({ user: PEER, group: "group-1", button: "p1:allow" }),
  );
  expect(on.action).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(bot.acknowledgeInteraction).toHaveBeenCalledWith("inter-1", 0),
  );
});

test("没有 user_openid 的点击：只应答、不回调", async () => {
  const { bot, on } = await connected();
  bot.emit("interaction", null, interactionOf({ button: "p1:allow" }));
  expect(on.action).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(bot.acknowledgeInteraction).toHaveBeenCalledWith("inter-1", 0),
  );
});

test("缺 button_data 的点击：只应答、不回调", async () => {
  const { bot, on } = await connected();
  bot.emit("interaction", null, interactionOf({ user: PEER }));
  expect(on.action).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(bot.acknowledgeInteraction).toHaveBeenCalledWith("inter-1", 0),
  );
});

test("应答失败吞掉，不影响后续事件", async () => {
  const { bot, on } = await connected();
  bot.acknowledgeInteraction.mockRejectedValueOnce(new Error("平台拒了"));
  bot.emit("interaction", null, interactionOf({ group: "g", button: "v" }));
  await new Promise((r) => setImmediate(r));
  expect(on.action).not.toHaveBeenCalled();
});

// ---- send ----

test("4 条被动回复带 msgId 与单调的 msg_seq；第 5 条退到主动消息", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf());
  for (let i = 0; i < 4; i++)
    expect(await adapter.send(PEER, { kind: "text", text: `第 ${i} 条` })).toBe(
      "ok",
    );
  await adapter.send(PEER, { kind: "text", text: "第五条" });
  const sent = sentOf(bot);
  expect(sent.slice(0, 4).map((s) => s.target.msgId)).toEqual([
    MSG,
    MSG,
    MSG,
    MSG,
  ]);
  expect(sent.slice(0, 4).map((s) => s.extra?.msg_seq)).toEqual([1, 2, 3, 4]);
  // 主动消息：不带 msg_id，msg_seq 来自适配器自己的计数器
  expect(sent[4]?.target).toEqual({ scope: "c2c", targetId: PEER });
  expect(sent[4]?.extra).toEqual({ msg_seq: 1 });
  await adapter.send(PEER, { kind: "text", text: "第六条" });
  expect(sentOf(bot)[5]?.extra).toEqual({ msg_seq: 2 });
});

test("新的入站消息重设名额：又可以用 4 个被动名额", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf({ id: "m1" }));
  for (let i = 0; i < 5; i++)
    await adapter.send(PEER, { kind: "text", text: `${i}` });
  bot.emit("message", null, c2cOf({ id: "m2" }));
  await adapter.send(PEER, { kind: "text", text: "再来" });
  const last = sentOf(bot).at(-1);
  expect(last?.target.msgId).toBe("m2");
  expect(last?.extra).toEqual({ msg_seq: 1 });
});

test("没有锚点直接走主动消息", async () => {
  const { bot, adapter } = await connected();
  await adapter.send(PEER, { kind: "text", text: "任务跑完了" });
  const sent = sentOf(bot)[0];
  expect(sent?.target).toEqual({ scope: "c2c", targetId: PEER });
  expect(sent?.target.msgId).toBeUndefined();
});

test("text：content + msgType 0", async () => {
  const { bot, adapter } = await connected();
  await adapter.send(PEER, { kind: "text", text: "纯文本" });
  expect(sentOf(bot)[0]).toMatchObject({ content: "纯文本", msgType: 0 });
});

test("choices：文字照发，附上 keyboard", async () => {
  const { bot, adapter } = await connected();
  await adapter.send(PEER, {
    kind: "choices",
    text: "1. 通过  2. 拒绝",
    choices: [
      { value: "p1:allow", label: "通过" },
      { value: "p1:deny", label: "拒绝" },
    ],
  });
  const sent = sentOf(bot)[0];
  expect(sent?.content).toBe("1. 通过  2. 拒绝");
  expect(sent?.keyboard?.content.rows).toHaveLength(1);
  expect(
    sent?.keyboard?.content.rows[0]?.buttons.map((b) => b.action.data),
  ).toEqual(["p1:allow", "p1:deny"]);
});

/** 真实的 PNG / JPEG 头：适配器按魔数判，不是 png / jpg 的图片一律降级成文件。 */
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const GIF = Buffer.from("GIF89a\x01\x00");

test("image：png / jpeg 字节按图片上传，再发不带 content 的媒体消息", async () => {
  for (const [bytes, name] of [
    [PNG, "a.png"],
    [JPEG, "b.jpg"],
  ] as const) {
    const { bot, adapter } = await connected();
    await adapter.send(PEER, { kind: "image", bytes, name });
    expect(bot.uploadMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        fileType: 1,
        fileName: name,
        srvSendMsg: false,
      }),
    );
    const sent = sentOf(bot)[0];
    expect(sent?.media).toEqual({ file_info: "file-info" });
    expect(sent?.content).toBeUndefined();
  }
});

test("image：不是 png / jpg（svg、gif 等）降级成文件上传", async () => {
  for (const [bytes, name] of [
    [SVG, "hello.svg"],
    [GIF, "a.gif"],
  ] as const) {
    const { bot, adapter } = await connected();
    await adapter.send(PEER, { kind: "image", bytes, name });
    expect(bot.uploadMedia).toHaveBeenCalledWith(
      expect.objectContaining({ fileType: 4, fileName: name }),
    );
    expect(sentOf(bot)[0]?.media).toEqual({ file_info: "file-info" });
  }
});

test("file：按文件上传", async () => {
  const { bot, adapter } = await connected();
  await adapter.send(PEER, {
    kind: "file",
    bytes: Buffer.from("pdf"),
    name: "r.pdf",
    mime: "application/pdf",
  });
  expect(bot.uploadMedia).toHaveBeenCalledWith(
    expect.objectContaining({ fileType: 4, fileName: "r.pdf" }),
  );
  expect(sentOf(bot)[0]?.media).toEqual({ file_info: "file-info" });
});

test("上传失败直接抛，不占被动名额", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf());
  bot.uploadMedia.mockRejectedValueOnce(new Error("上传失败"));
  await expect(
    adapter.send(PEER, {
      kind: "image",
      bytes: Buffer.from("x"),
      name: "a.png",
    }),
  ).rejects.toThrow("上传失败");
  expect(bot.send).not.toHaveBeenCalled();
  // 名额没用掉：下一条仍是 1
  await adapter.send(PEER, { kind: "text", text: "还在" });
  expect(sentOf(bot)[0]?.extra).toEqual({ msg_seq: 1 });
});

test("主动消息被平台拒绝的业务码返回 blocked", async () => {
  const { bot, adapter } = await connected();
  for (const code of [40054004, 40054013]) {
    bot.send.mockRejectedValueOnce(
      new ApiError("拒绝", 403, "/v2/users/x/messages", code, "业务拒绝"),
    );
    expect(await adapter.send(PEER, { kind: "text", text: "hi" })).toBe(
      "blocked",
    );
  }
});

test("平台错误翻成人话：带 bizMessage 的是中文翻译，且不带请求路径", async () => {
  const { bot, adapter } = await connected();
  // 请求路径里有用户的 openid：不能出现在给用户看的消息里
  bot.send.mockRejectedValueOnce(
    new ApiError(
      "请求失败",
      400,
      `/v2/users/${PEER}/messages`,
      50002,
      "太快了",
    ),
  );
  const err = await adapter
    .send(PEER, { kind: "text", text: "hi" })
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe("QQ 平台拒绝了这次发送：太快了（50002）");
  expect((err as Error).message.includes(PEER)).toBe(false);
});

test("上传失败也要翻成人话", async () => {
  const { bot, adapter } = await connected();
  bot.uploadMedia.mockRejectedValueOnce(
    new ApiError(
      "请求失败",
      400,
      `/v2/users/${PEER}/files`,
      850019,
      "富媒体文件格式不支持",
    ),
  );
  await expect(
    adapter.send(PEER, { kind: "image", bytes: PNG, name: "a.png" }),
  ).rejects.toThrow("QQ 平台拒绝了这次发送：富媒体文件格式不支持（850019）");
});

test("没有 bizMessage 的业务错误与网络错误原样抛", async () => {
  const { bot, adapter } = await connected();
  const noMessage = new ApiError("限流", 429, "/v2/users/x/messages", 50002);
  bot.send.mockRejectedValueOnce(noMessage);
  await expect(adapter.send(PEER, { kind: "text", text: "hi" })).rejects.toBe(
    noMessage,
  );
  const net = new Error("socket hang up");
  bot.send.mockRejectedValueOnce(net);
  await expect(adapter.send(PEER, { kind: "text", text: "hi" })).rejects.toBe(
    net,
  );
});

test("没有启动（或已经停掉）时 send 报错", async () => {
  const { adapter } = setup();
  await expect(adapter.send(PEER, { kind: "text", text: "x" })).rejects.toThrow(
    "QQ 适配器没有在运行",
  );
});

// ---- openStream ----

test("openStream 用锚点的 msgId 开流，并占掉一个被动名额", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf());
  const stream = await adapter.openStream?.(PEER);
  expect(bot.openStream).toHaveBeenCalledWith({
    target: { scope: "c2c", targetId: PEER, msgId: MSG },
  });
  await stream?.update("已发出的全文");
  await stream?.finish();
  expect(bot.streams[0]?.update).toHaveBeenCalledWith("已发出的全文");
  expect(bot.streams[0]?.complete).toHaveBeenCalledTimes(1);
  // 名额只剩 3 个
  for (let i = 0; i < 3; i++)
    await adapter.send(PEER, { kind: "text", text: `${i}` });
  await adapter.send(PEER, { kind: "text", text: "第四条" });
  const sent = sentOf(bot);
  expect(sent.slice(0, 3).map((s) => s.extra?.msg_seq)).toEqual([2, 3, 4]);
  expect(sent[3]?.target.msgId).toBeUndefined();
});

test("openStream：结尾是引用块时收尾帧再追加一行不可见字符（QQ 流式里结尾的引用块不显示）", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf());
  const stream = await adapter.openStream?.(PEER);
  await stream?.update("正文\n\n> 引用一行");
  await stream?.finish();
  const { update, complete } = bot.streams[0] ?? {};
  // 追加的帧是上一帧的延伸（流的帧不能回改），并且排在收尾之前
  expect(update?.mock.calls).toEqual([
    ["正文\n\n> 引用一行"],
    ["正文\n\n> 引用一行\n\n\u200B"],
  ]);
  expect(update?.mock.invocationCallOrder[1]).toBeLessThan(
    complete?.mock.invocationCallOrder[0] ?? 0,
  );
});

test("openStream：引用块不在结尾、或根本没有引用块，收尾帧不动", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf());
  for (const text of ["> 引用\n\n后面还有正文", "a > b", "没有引用"]) {
    const stream = await adapter.openStream?.(PEER);
    await stream?.update(text);
    await stream?.finish();
  }
  for (const s of bot.streams) expect(s.update).toHaveBeenCalledTimes(1);
});

test("openStream：追加的那一帧发不出去，收尾照样进行", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf());
  const stream = await adapter.openStream?.(PEER);
  await stream?.update("> 引用");
  bot.streams[0]?.update.mockRejectedValueOnce(new Error("网络抖了一下"));
  await expect(stream?.finish()).resolves.toBeUndefined();
  expect(bot.streams[0]?.complete).toHaveBeenCalledTimes(1);
});

test("没有被动名额时 openStream 抛错（网关会降级成普通发送）", async () => {
  const { adapter } = await connected();
  await expect(adapter.openStream?.(PEER)).rejects.toThrow(
    "没有可用于被动回复的消息",
  );
});

// ---- typing ----

test("没有锚点时「正在输入」什么都不发", async () => {
  const { bot, adapter } = await connected();
  await adapter.typing?.(PEER);
  expect(bot.sendTyping).not.toHaveBeenCalled();
});

test("有锚点时发一次「正在输入」，不占名额", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf());
  await adapter.typing?.(PEER);
  expect(bot.sendTyping).toHaveBeenCalledWith(
    { scope: "c2c", targetId: PEER, msgId: MSG },
    30,
  );
  await adapter.send(PEER, { kind: "text", text: "x" });
  expect(sentOf(bot)[0]?.extra).toEqual({ msg_seq: 1 });
});

test("「正在输入」失败原样抛（网关吞掉）", async () => {
  const { bot, adapter, on } = await connected();
  on.message.mockImplementation(() => {});
  bot.emit("message", null, c2cOf());
  bot.sendTyping.mockRejectedValueOnce(new Error("平台忙"));
  await expect(adapter.typing?.(PEER)).rejects.toThrow("平台忙");
});

// ---- stop ----

test("stop 停掉 bot 并等 running 落定（错误吞掉）", async () => {
  const { bot, adapter } = await connected();
  bot.stop.mockImplementationOnce(() => bot.run.reject(new Error("关了")));
  await expect(adapter.stop()).resolves.toBeUndefined();
  expect(bot.stop).toHaveBeenCalledTimes(1);
});

test("stop 之后的入站被丢", async () => {
  const { bot, adapter, on } = await connected();
  await adapter.stop();
  bot.emit("message", null, c2cOf());
  bot.emit("interaction", null, interactionOf({ user: PEER, button: "v" }));
  expect(on.message).not.toHaveBeenCalled();
  expect(on.action).not.toHaveBeenCalled();
});

test("stop 之后 send 报错（渠道已经停了）", async () => {
  const { adapter } = await connected();
  await adapter.stop();
  await expect(adapter.send(PEER, { kind: "text", text: "x" })).rejects.toThrow(
    "QQ 适配器没有在运行",
  );
});
