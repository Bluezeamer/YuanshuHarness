// 只留尾部的运行日志（schedule.md §9）：内存里留最后 cap 字节，定时与收尾时整体写盘。
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const LOG_CAP = 256 * 1024;
const FLUSH_MS = 2000;

export class TailLog {
  private tail = Buffer.alloc(0);
  private dropped = 0;
  // 起始为 true：文件一开始就存在，界面不会点到空链接
  private dirty = true;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    readonly file: string,
    private readonly cap = LOG_CAP,
  ) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.flush();
    this.timer = setInterval(() => this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  write(data: Buffer): void {
    this.tail = Buffer.concat([this.tail, data]);
    if (this.tail.length > this.cap) {
      this.dropped += this.tail.length - this.cap;
      this.tail = this.tail.subarray(this.tail.length - this.cap);
    }
    this.dirty = true;
  }

  /** 日志末尾 max 个字符（去首尾空白），给运行记录的摘要用。 */
  text(max: number): string {
    return this.tail.toString("utf8").trim().slice(-max);
  }

  /** 立即落盘（要读文件时才不必等定时器）。 */
  sync(): void {
    this.flush();
  }

  close(): void {
    clearInterval(this.timer);
    this.flush();
  }

  private flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const head =
      this.dropped > 0 ? `[${this.dropped} earlier bytes dropped]\n` : "";
    writeFileSync(this.file, Buffer.concat([Buffer.from(head), this.tail]));
  }
}
