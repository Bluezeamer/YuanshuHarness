import { randomInt } from "node:crypto";

// IM 配对码（设计见 docs/model/im.md §3）：只在内存里，重启即失效，不进库。
// 码携带要绑定的工作区，且只对生成它的渠道有效；同一对端连续输错会锁一段时间。

/** 配对码有效期：1 小时。 */
export const IM_PAIRING_TTL_MS = 60 * 60_000;
/** 每个渠道同时待用的码上限。 */
export const IM_PAIRING_MAX_PENDING = 3;
/** 同一 (渠道, 对端) 连续失败次数上限，到了就锁定。 */
export const IM_PAIRING_MAX_FAILURES = 5;
/** 锁定时长。 */
export const IM_PAIRING_LOCK_MS = 60 * 60_000;

// 去掉容易看混的 0/O、1/I/L，剩下 31 个字符（与 devices/pairing.ts 同一套字母表）；8 位约 40 位熵。
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;

interface CodeEntry {
  channelId: string;
  workspaceId: string;
  expiresAt: number;
}

interface FailureEntry {
  count: number;
  lastAt: number;
  lockedUntil?: number;
}

export class ImPairingError extends Error {
  constructor(
    readonly code: "too_many_pending",
    message: string,
  ) {
    super(message);
  }
}

// 没有定时器：过期码与过期锁都在访问时顺手清掉（照 devices/pairing.ts）。
export class ImPairing {
  private readonly codes = new Map<string, CodeEntry>();
  private readonly failures = new Map<string, FailureEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  /** 生成一个 8 位码，记下它要绑定的工作区；该渠道待用码已满就抛 too_many_pending。 */
  create(
    channelId: string,
    workspaceId: string,
  ): { code: string; expiresAt: string } {
    this.sweep();
    let pending = 0;
    for (const e of this.codes.values())
      if (e.channelId === channelId) pending++;
    if (pending >= IM_PAIRING_MAX_PENDING)
      throw new ImPairingError(
        "too_many_pending",
        `这个渠道还有 ${pending} 个没用过的配对码，等用过或过期再生成`,
      );
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++)
      code += ALPHABET.charAt(randomInt(ALPHABET.length));
    const expiresAt = this.now() + IM_PAIRING_TTL_MS;
    this.codes.set(code, { channelId, workspaceId, expiresAt });
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * 一次性兑换，不区分大小写与首尾空白。成功清零该对端的失败计数；
   * 失败累计到上限后锁定，锁定期内连正确的码也返回 locked（且不消耗这个码）。
   */
  redeem(
    channelId: string,
    peerId: string,
    raw: string,
  ):
    | { ok: true; workspaceId: string }
    | { ok: false; reason: "invalid" | "locked" } {
    this.sweep();
    const key = failureKey(channelId, peerId);
    if (this.failures.get(key)?.lockedUntil !== undefined)
      return { ok: false, reason: "locked" };
    const code = raw.trim().toUpperCase();
    const entry = this.codes.get(code);
    // 码只对生成它的渠道有效；跨渠道用等于输错。
    if (!entry || entry.channelId !== channelId) {
      this.fail(key);
      return { ok: false, reason: "invalid" };
    }
    this.codes.delete(code);
    this.failures.delete(key);
    return { ok: true, workspaceId: entry.workspaceId };
  }

  private fail(key: string): void {
    const now = this.now();
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    this.failures.set(
      key,
      count >= IM_PAIRING_MAX_FAILURES
        ? { count, lastAt: now, lockedUntil: now + IM_PAIRING_LOCK_MS }
        : { count, lastAt: now },
    );
  }

  /** 过期码、过期的锁、闲置超过一个窗口的失败计数都清掉。 */
  private sweep(): void {
    const now = this.now();
    for (const [code, e] of this.codes)
      if (e.expiresAt <= now) this.codes.delete(code);
    for (const [key, f] of this.failures) {
      const expired =
        f.lockedUntil !== undefined
          ? f.lockedUntil <= now
          : now - f.lastAt >= IM_PAIRING_LOCK_MS;
      if (expired) this.failures.delete(key);
    }
  }
}

const failureKey = (channelId: string, peerId: string): string =>
  `${channelId}\u0000${peerId}`;
