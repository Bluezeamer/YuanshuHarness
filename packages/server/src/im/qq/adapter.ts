// QQ 官方机器人适配器（设计见 docs/model/im.md §8、§10、§11）：用官方 SDK 管连接与协议，这里只做薄适配——
// 把入站事件归一成 ImInbound / ImAction，把 ImOut 翻成 bot.send 的参数，并补上 SDK 没接进发送流程的三件事：
// 被动回复名额（ReplyWindow）、单调的 msg_seq、主动消息降级。

import {
  ApiError,
  type InlineKeyboard,
  type InteractionEvent,
  type Logger,
  MediaFileType,
  QQBot,
  type QQBotInboundMessage,
  type ReplyTarget,
} from "@tencent-connect/qqbot-nodejs";
import type { ImAdapterFactory } from "../platforms.js";
import type { ImLog } from "../ports.js";
import type {
  ImAdapter,
  ImCaps,
  ImHandlers,
  ImInbound,
  ImInboundAttachment,
  ImOut,
  ImSendResult,
  ImStream,
} from "../types.js";
import { openQqAttachment } from "./download.js";
import { keyboardOf } from "./keyboard.js";
import { ReplyWindow } from "./reply-window.js";

/** 等连接的时长：超了就停掉，把原因交给渠道状态。 */
const CONNECT_TIMEOUT_MS = 30_000;
/** msg_seq 的平台上限，到顶回到 1。 */
const MSG_SEQ_MAX = 65_535;
/** 主动消息被平台拒绝的业务码：对方没开主动消息开关 / 不是好友之类。 */
const BLOCKED_CODES = new Set([40054004, 40054013]);

/** QQ 单聊的能力位：有原生流式与按钮，没有编辑接口。 */
const CAPS: ImCaps = {
  maxText: 4000,
  stream: true,
  edit: false,
  buttons: true,
  typing: true,
  files: true,
};

/** 适配器用到的 SDK 成员；测试给假 bot 就实现这几个。 */
export type QqBotLike = Pick<
  QQBot,
  | "on"
  | "start"
  | "stop"
  | "send"
  | "sendTyping"
  | "openStream"
  | "uploadMedia"
  | "acknowledgeInteraction"
  | "connectionState"
>;

export interface QqAdapterOptions {
  channelId: string;
  credentials: Record<string, string>;
  log: ImLog;
  /** 测试注入假 bot；默认是 SDK 的 QQBot（只传 appId、appSecret、logger）。 */
  createBot?: (init: {
    appId: string;
    appSecret: string;
    logger: Logger;
  }) => QqBotLike;
  /** 传给附件下载的 fetch（测试注入）。 */
  fetchFn?: typeof fetch;
}

/** SDK 每个请求都打 info、debug 里有请求体：只把 warn / error 转出去。 */
const sdkLoggerOf = (log: ImLog): Logger => ({
  info: () => {},
  debug: () => {},
  warn: (message) => log.warn(message),
  error: (message) => log.warn(message),
});

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * 平台给了错误码就是「拒绝」，翻成人话给用户看；**不带请求路径**（里面有用户的 openid）。
 * 没有 bizMessage 的原样抛。
 */
const rethrow = (err: unknown): never => {
  if (err instanceof ApiError && err.bizMessage !== undefined)
    throw new Error(
      `QQ 平台拒绝了这次发送：${err.bizMessage}（${err.bizCode}）`,
    );
  throw err;
};

/** QQ 单聊的图片只支持 png / jpg（官方「富媒体消息概述」），其余图片降级成文件。 */
function isQqImage(bytes: Buffer): boolean {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((b, i) => bytes[i] === b)) return true;
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * QQ 的流式消息结尾是引用块（`>`）时，这一块不显示（真机所见）：收尾帧再追加一行不可见字符，让引用块不是最后一块
 * （官方 markdown 文档给多余空行的写法就是 \u200B 行）。只能加在收尾帧：流的每一帧都得是上一帧的延伸，否则 40007。
 */
const QUOTE_TAIL = "\n\n\u200B";
const endsWithQuote = (text: string): boolean =>
  /^ {0,3}>/.test(text.slice(text.lastIndexOf("\n") + 1));

/** 主动消息被平台拒绝（对方没开主动消息 / 不是好友）：网关据此把聊天标成 blocked。 */
const isBlocked = (err: unknown): boolean =>
  err instanceof ApiError &&
  err.bizCode !== undefined &&
  BLOCKED_CODES.has(err.bizCode);

/** 附件名：平台给的 filename、URL 路径末段（去掉查询与锚点）、兜底。 */
function attachmentNameOf(att: { filename?: string; url: string }): string {
  if (att.filename !== undefined && att.filename !== "") return att.filename;
  const last = att.url
    .replace(/[?#].*$/, "")
    .split("/")
    .at(-1);
  return last !== undefined && last !== "" ? last : "attachment";
}

/** 语音附件：转写在 `asr_refer_text`，优先下平台转好的 wav（`url` 是 silk）。 */
function voiceOf(
  att: {
    content_type: string;
    url: string;
    size?: number;
    voice_wav_url?: string;
    asr_refer_text?: string;
  },
  fetchFn: typeof fetch,
): ImInboundAttachment {
  const wav = att.voice_wav_url;
  return {
    name: wav === undefined ? "voice.silk" : "voice.wav",
    mime: wav === undefined ? "audio/silk" : "audio/wav",
    size: att.size,
    voice: { transcript: att.asr_refer_text ?? "" },
    open: () => openQqAttachment(wav ?? att.url, fetchFn),
  };
}

interface Session {
  bot: QqBotLike;
  /** 长跑的连接 Promise（连上以后才结算）。 */
  running: Promise<void>;
  /** stop 之后收到的事件一律丢。 */
  stopped: boolean;
}

export function createQqAdapter(opts: QqAdapterOptions): ImAdapter {
  const { channelId, log } = opts;
  let window = new ReplyWindow();
  const fetchFn = opts.fetchFn ?? fetch;
  const createBot =
    opts.createBot ??
    ((init) =>
      new QQBot({
        appId: init.appId,
        appSecret: init.appSecret,
        logger: init.logger,
      }));

  let session: Session | null = null;
  let handlers: ImHandlers | null = null;
  /** 主动消息自己的序号：没有锚点时也不让两条撞同一个值。 */
  let proactiveSeq = 0;

  const nextProactiveSeq = (): number => {
    proactiveSeq = (proactiveSeq % MSG_SEQ_MAX) + 1;
    return proactiveSeq;
  };

  /** 连接结束 / 启动失败：名额、序号与回调全清掉，重开时从头算。 */
  const reset = (): void => {
    session = null;
    handlers = null;
    window = new ReplyWindow();
    proactiveSeq = 0;
  };

  /** 出站目标：有被动名额就带锚点与序号，没有就走主动消息。 */
  const targetOf = (
    peerId: string,
  ): { target: ReplyTarget; extra: Record<string, unknown> } => {
    const slot = window.take(peerId);
    return slot
      ? {
          target: { scope: "c2c", targetId: peerId, msgId: slot.msgId },
          extra: { msg_seq: slot.seq },
        }
      : {
          target: { scope: "c2c", targetId: peerId },
          extra: { msg_seq: nextProactiveSeq() },
        };
  };

  const inboundOf = (msg: QQBotInboundMessage): ImInbound => ({
    channelId,
    peerId: msg.author.id,
    msgId: msg.messageId,
    text: msg.content,
    attachments: (msg.attachments ?? []).map((att) =>
      att.content_type === "voice"
        ? voiceOf(att, fetchFn)
        : {
            name: attachmentNameOf(att),
            mime: att.content_type,
            size: att.size,
            open: () => openQqAttachment(att.url, fetchFn),
          },
    ),
  });

  /** 入站 C2C：先锚定再回调，没配对的对端也要有锚点（配对成功的回复要靠它）。 */
  const onMessage = (msg: QQBotInboundMessage): void => {
    if (!session || session.stopped || msg.kind !== "c2c") return;
    window.anchor(msg.author.id, msg.messageId);
    handlers?.message(inboundOf(msg));
  };

  /** 只应答不回调：不是私聊里的按钮，或点击没带值。 */
  const acknowledgeOnly = (ev: InteractionEvent): void => {
    const bot = session?.bot;
    void bot?.acknowledgeInteraction(ev.id, 0).catch(() => {
      // 应答失败没得做；平台那头过一会儿自己转圈结束。
    });
  };

  /** 入站按钮点击：私聊且带 button_data 才交给网关，其余只应答。 */
  const onInteraction = (ev: InteractionEvent): void => {
    if (!session || session.stopped) return;
    const peerId = ev.user_openid;
    const value = ev.data.resolved.button_data;
    // 群里的点击、没有 user_openid、点击没带值：应答完就丢。
    if (peerId === undefined || ev.group_openid !== undefined || !value) {
      acknowledgeOnly(ev);
      return;
    }
    handlers?.action({
      channelId,
      peerId,
      value,
      ack: () =>
        session?.bot.acknowledgeInteraction(ev.id, 0) ?? Promise.resolve(),
    });
  };

  const start = async (on: ImHandlers): Promise<void> => {
    handlers = on;
    const bot = createBot({
      appId: opts.credentials.appId ?? "",
      appSecret: opts.credentials.appSecret ?? "",
      logger: sdkLoggerOf(log),
    });
    // 连上（或连接提前结束）时结算一次；超时由外面的定时器管。
    // 连上后 start() 自己会把状态改成 connecting，所以「已经连上」要在调之前看。
    const alreadyConnected = bot.connectionState === "connected";
    let settle: (err: Error | null) => void = () => {};
    const outcome = new Promise<Error | null>((done) => {
      settle = done;
    });
    bot.on("connection", (state) => {
      if (state === "connected") settle(null);
    });
    bot.on("message", (_ctx, msg) => onMessage(msg));
    bot.on("interaction", (_ctx, ev) => onInteraction(ev));
    bot.on("error", (err) => log.warn(`QQ 连接错误：${channelId}`, err));

    const running = bot.start();
    running.then(
      () => settle(new Error("连接已关闭")),
      (err: unknown) =>
        settle(err instanceof Error ? err : new Error(messageOf(err))),
    );
    const current: Session = { bot, running, stopped: false };
    session = current;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<Error>((done) => {
      timer = setTimeout(
        () => done(new Error("连接 QQ 平台超时")),
        CONNECT_TIMEOUT_MS,
      );
      timer.unref?.();
    });
    const error = alreadyConnected
      ? null
      : await Promise.race([outcome, timeout]);
    clearTimeout(timer);
    if (error) {
      current.stopped = true;
      reset();
      bot.stop();
      // 不等 running：它卡住时不能把渠道状态一直挂在 starting 上。
      void running.catch(() => {});
      throw error;
    }
    // 连上之后 `running` 才结算：渠道已是 running，只记日志，不把状态翻回 error。
    void running.catch((err: unknown) => {
      if (!current.stopped) log.warn(`QQ 连接已断开：${channelId}`, err);
    });
  };

  const stop = async (): Promise<void> => {
    const current = session;
    reset();
    if (!current) return;
    current.stopped = true;
    current.bot.stop();
    await current.running.catch(() => {});
  };

  /** 文字与选项：选项画成按钮（文字形式由网关另发）。 */
  const textBodyOf = (
    out: Extract<ImOut, { kind: "text" | "choices" }>,
  ): Omit<Parameters<QqBotLike["send"]>[0], "target"> => {
    if (out.kind === "text") return { content: out.text, msgType: 0 };
    const keyboard: InlineKeyboard = keyboardOf(out.choices);
    return { content: out.text, msgType: 0, keyboard };
  };

  /** 图片与文件：先上传拿到 file_info（失败直接抛，不占被动名额），再发一条媒体消息。 */
  const mediaBodyOf = async (
    bot: QqBotLike,
    peerId: string,
    out: Extract<ImOut, { kind: "image" | "file" }>,
  ): Promise<Omit<Parameters<QqBotLike["send"]>[0], "target">> => {
    // 图片只在字节确实是 png / jpg 时按图片传，其余（svg、gif、webp…）降级成文件。
    const image = out.kind === "image" && isQqImage(out.bytes);
    const upload = await bot.uploadMedia({
      target: { scope: "c2c", targetId: peerId },
      fileType: image ? MediaFileType.IMAGE : MediaFileType.FILE,
      buffer: out.bytes,
      fileName: out.name,
      srvSendMsg: false,
    });
    // 媒体消息不带 content
    return { media: { file_info: upload.file_info } };
  };

  const send = async (peerId: string, out: ImOut): Promise<ImSendResult> => {
    const bot = session?.bot;
    if (!bot) throw new Error("QQ 适配器没有在运行");
    try {
      const body =
        out.kind === "image" || out.kind === "file"
          ? await mediaBodyOf(bot, peerId, out)
          : textBodyOf(out);
      const { target, extra } = targetOf(peerId);
      await bot.send({ ...body, target, extra });
      return "ok";
    } catch (err) {
      if (isBlocked(err)) return "blocked";
      return rethrow(err);
    }
  };

  const openStream = async (peerId: string): Promise<ImStream> => {
    const bot = session?.bot;
    if (!bot) throw new Error("QQ 适配器没有在运行");
    const slot = window.take(peerId);
    if (!slot) throw new Error("没有可用于被动回复的消息");
    const stream = bot.openStream({
      target: { scope: "c2c", targetId: peerId, msgId: slot.msgId },
    });
    let last = "";
    return {
      update: (fullText) => {
        last = fullText;
        return stream.update(fullText);
      },
      finish: async () => {
        // 追加失败不拦收尾：update 抛错时待发的文字已经是追加后的，complete 照样把它作为收尾帧发出。
        if (endsWithQuote(last))
          await stream.update(`${last}${QUOTE_TAIL}`).catch(() => {});
        await stream.complete();
      },
    };
  };

  /** 「正在输入」：只读锚点，不占名额；失败原样抛（网关吞掉）。 */
  const typing = async (peerId: string): Promise<void> => {
    const bot = session?.bot;
    const msgId = window.peek(peerId);
    if (!bot || msgId === null) return;
    await bot.sendTyping({ scope: "c2c", targetId: peerId, msgId }, 30);
  };

  return { caps: CAPS, start, stop, send, openStream, typing };
}

export const qqAdapterFactory: ImAdapterFactory = (ctx) =>
  createQqAdapter({
    channelId: ctx.channelId,
    credentials: ctx.credentials,
    log: ctx.log,
  });
