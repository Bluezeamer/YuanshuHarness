import type { Readable } from "node:stream";

// IM 接入的适配器接口（设计见 docs/model/im.md §10）：网关与平台之间只有这一窄口。
// 能力静态声明、不在运行时猜；通知类的能力位为假时，网关降级到纯文本底线。

export type ImPlatform = "qq" | "dingtalk";

/** 适配器静态声明的能力，网关据此降级；不在运行时猜。 */
export interface ImCaps {
  maxText: number; // 单条文字上限（字符）
  stream: boolean; // 有原生流式
  edit: boolean; // 能编辑已发消息
  buttons: boolean; // 能放按钮并回收点击
  typing: boolean; // 「正在输入」
  files: boolean; // 能发文件 / 图片
}

export interface ImInboundAttachment {
  name: string;
  mime?: string;
  size?: number;
  /** 语音消息：平台给的转写（没有转写是空串）。有这个字段就是语音。 */
  voice?: { transcript: string };
  /** 适配器负责下载（含来源域名与内网地址校验），网关只管把流落盘。 */
  open(): Promise<Readable>;
}

export interface ImInbound {
  channelId: string;
  peerId: string; // 平台给的对端标识
  msgId: string; // 平台消息 id，网关据此去重
  text: string;
  attachments: ImInboundAttachment[];
}

/** 按钮点击（渠道 caps.buttons 为真才会有）。 */
export interface ImAction {
  channelId: string;
  peerId: string;
  value: string; // 按钮上带的值，网关画按钮时填的
  ack(): Promise<void>; // 平台要求应答的点击（如 QQ 的 INTERACTION_CREATE）由适配器在这里应答
}

export type ImOut =
  | { kind: "text"; text: string }
  | {
      kind: "choices";
      text: string;
      choices: { value: string; label: string }[];
    } // buttons 为真画按钮；文字形式网关总会另发
  // 适配器可以就近降级成文件（如 QQ 的图片只支持 png / jpg）
  | { kind: "image"; bytes: Buffer; name: string }
  | { kind: "file"; bytes: Buffer; name: string; mime: string };

export type ImSendResult = "ok" | "blocked";

export interface ImStream {
  /** 传全量文本；已发出的前缀不可改，所以只能在末尾追加。 */
  update(fullText: string): Promise<void>;
  finish(): Promise<void>;
}

export interface ImHandlers {
  message(m: ImInbound): void;
  action(a: ImAction): void;
}

export interface ImAdapter {
  readonly caps: ImCaps;
  start(on: ImHandlers): Promise<void>;
  stop(): Promise<void>;
  /** 发不出去（平台不允许）返回 "blocked"，不抛；网络类错误才抛。 */
  send(peerId: string, out: ImOut): Promise<ImSendResult>;
  openStream?(peerId: string): Promise<ImStream>; // 只有 caps.stream 为真才有
  typing?(peerId: string): Promise<void>; // 只有 caps.typing 为真才有
}
