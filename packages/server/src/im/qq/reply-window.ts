// 被动回复的名额与锚点（设计见 docs/model/im.md §11）：平台对每条入站消息只允许在窗口内回 4 条，
// 每条回复要带那条入站消息的 id 与递增的 msg_seq。这里只管这笔账，不碰 I/O 与 SDK。

/** 每条入站消息最多回几条（超了平台报 40034128）。 */
const REPLY_LIMIT = 4;
/** 窗口时长：平台文档写 60 分钟，取一半留余量。 */
const REPLY_TTL_MS = 30 * 60_000;
/** 记住多少个对端的锚点，超了丢最早的。 */
const MAX_PEERS = 1000;

interface Anchor {
  msgId: string;
  /** 入站消息到达的时刻：过期从这一刻算，不从第一次回复算。 */
  at: number;
  /** 已经用掉的名额，也正好是下一条回复的 msg_seq（从 1 起）。 */
  used: number;
}

export class ReplyWindow {
  private readonly limit: number;
  private readonly ttlMs: number;
  private readonly maxPeers: number;
  private readonly now: () => number;
  /** 插入顺序就是新旧顺序：对已存在的对端重新 anchor 时先删再设。 */
  private readonly anchors = new Map<string, Anchor>();

  constructor(
    opts: {
      limit?: number;
      ttlMs?: number;
      maxPeers?: number;
      now?: () => number;
    } = {},
  ) {
    this.limit = opts.limit ?? REPLY_LIMIT;
    this.ttlMs = opts.ttlMs ?? REPLY_TTL_MS;
    this.maxPeers = opts.maxPeers ?? MAX_PEERS;
    this.now = opts.now ?? Date.now;
  }

  /** 收到对端一条入站消息：它成为这个对端新的被动回复锚点，名额与序号归零。 */
  anchor(peerId: string, msgId: string): void {
    this.anchors.delete(peerId);
    this.anchors.set(peerId, { msgId, at: this.now(), used: 0 });
    while (this.anchors.size > this.maxPeers) {
      const oldest = this.anchors.keys().next();
      if (oldest.done) break;
      this.anchors.delete(oldest.value);
    }
  }

  /** 取一个被动回复名额：没有锚点 / 已过期 / 名额用完返回 null。 */
  take(peerId: string): { msgId: string; seq: number } | null {
    const anchor = this.fresh(peerId);
    if (!anchor || anchor.used >= this.limit) return null;
    anchor.used += 1;
    return { msgId: anchor.msgId, seq: anchor.used };
  }

  /** 只读锚点 msgId（「正在输入」用，不占名额）；没有或已过期返回 null。 */
  peek(peerId: string): string | null {
    return this.fresh(peerId)?.msgId ?? null;
  }

  /** 没过期的锚点，过期的顺手丢掉。 */
  private fresh(peerId: string): Anchor | null {
    const anchor = this.anchors.get(peerId);
    if (!anchor) return null;
    if (this.now() - anchor.at >= this.ttlMs) {
      this.anchors.delete(peerId);
      return null;
    }
    return anchor;
  }
}
