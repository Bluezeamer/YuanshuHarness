// 聊天 ↔ 会话的连接件（设计见 docs/model/im.md §7、§8）：订阅一个会话的事件帧，把助手的输出变成发往 IM 的消息，
// 保活「正在输入」，把回复里的 file: 引用与 send_file 交付的文件发成图片 / 文件，并维护这个会话的待答弹窗队列、
// 按用户的回复作答。
// 只依赖注入进来的窄接口（LinkEntry / ImAdapter），不 import 会话池；网关负责把真实条目与适配器接进来。

import { isObject } from "../lib/validate.js";
import { YS_HOST } from "../session/address.js";
import { splitAttachmentMarkers } from "../session/attachments.js";
import type { PromptData } from "../session/prompts.js";
import {
  answerOf,
  chunkText,
  type FileRef,
  type PromptView,
  type ReplyPiece,
  renderPrompt,
  splitReply,
  streamablePrefix,
} from "./render.js";
import type { ImAdapter, ImOut, ImSendResult, ImStream } from "./types.js";

/** 「正在输入」的保活间隔。 */
const TYPING_KEEPALIVE_MS = 45_000;

/** 提示「文件在 WebUI 里看」时用的名字：label 为空就用路径末段。 */
const labelOf = (ref: FileRef): string =>
  ref.label.trim() !== ""
    ? ref.label.trim()
    : ref.path.split("/").at(-1) || ref.path;

/** 弹窗已经落定（别人答了、超时、撤销）：答复失败按「没有待答」处理，不当异常抛。 */
const isPromptGone = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "prompt_resolved" || code === "prompt_unknown";
};

/** 别处落定时告诉用户的一句话；outcome 不在表里就不发。 */
const RESOLVED_TEXT: Record<string, string> = {
  timeout: "超时了，按拒绝处理",
  cancelled: "已取消",
  answered: "已在别处处理",
};

/** 一轮的输出缓冲与流式状态：run.ended 时整份交给收尾任务，新一轮不会互相踩。 */
interface Turn {
  /** 每个助手消息一段，按空行拼接；message.ended 用最终文字覆盖这一段。 */
  segments: string[];
  useStream: boolean;
  stream: ImStream | null;
  /** 已经成功送到流里的全文：前缀检查与降级余量都以它为准。 */
  streamed: string;
  /** 还没送出去的最新全文：update 在飞时只留这一份，不排队。 */
  latest: string | null;
  /** 这一轮不再走流（打开 / 更新失败、前缀被改、超出上限），余量在收尾时用文字发。 */
  broken: boolean;
  /** 在跑的流式发送链：新的文字只改 latest，不另起一条，收尾时等它落地。 */
  flushing: Promise<void> | null;
}

const turnText = (t: Turn): string =>
  t.segments.filter((s) => s.trim() !== "").join("\n\n");

/** SessionEntry 的子集；池里的真实条目满足它，测试用假的。 */
export interface LinkEntry {
  subscribe(sub: { send(frame: string): void; close?(): void }): () => void;
  stop(): Promise<void>;
  answerPrompt(
    promptId: string,
    a: { optionId?: unknown; text?: unknown },
  ): void;
}

export interface FileRead {
  bytes: Buffer;
  name: string;
  mime: string;
}

export interface ChatLinkDeps {
  adapter: ImAdapter;
  peerId: string;
  entry: LinkEntry;
  /** 每次 adapter.send 的结果记账（网关据此维护 im_chats.proactive）；不含被吞掉的异常。 */
  onSendResult(r: ImSendResult): void;
  /** 读 `file:` 引用指向的文件；读不到返回 null（原因由实现自己记日志）。 */
  readFile(ref: FileRef): Promise<FileRead | null>;
  log: { warn(message: string, err?: unknown): void };
  /** 「正在输入」保活间隔，默认 45_000；测试用假定时器时可以不改。 */
  typingKeepaliveMs?: number;
}

export class ChatLink {
  private unsubscribe: (() => void) | null = null;
  private closed = false;
  private turn: Turn | null = null;
  private typingTimer: NodeJS.Timeout | null = null;
  /** 这个会话的待答弹窗，按到达顺序；队首就是正在等用户答的那个。 */
  private readonly prompts: PromptData[] = [];
  /** 本连接刚答过的弹窗：prompt.resolved 用来区分「自己答的」与「别处处理的」。 */
  private readonly answered = new Set<string>();
  /** 只有订阅后的第一个快照替换弹窗队列，之后的快照忽略。 */
  private snapshotted = false;
  /** 发件队列：前一条结算后才发下一条，保证弹窗 / 回复 / 提示的先后顺序。 */
  private readonly outbox: { task: () => Promise<void>; done(): void }[] = [];
  private pumping = false;

  constructor(private readonly deps: ChatLinkDeps) {
    // 池里的 subscribe 会先同步送来一帧快照。
    this.unsubscribe = deps.entry.subscribe({
      send: (frame) => this.onFrame(frame),
    });
  }

  /** 队首弹窗（正在等用户答的那个）；没有返回 null。 */
  pending(): { prompt: PromptData; view: PromptView } | null {
    const prompt = this.prompts[0];
    return prompt ? { prompt, view: renderPrompt(prompt) } : null;
  }

  /** 用户的一条回复当作队首弹窗的答复。成功也不在这里出队，等 prompt.resolved 帧。 */
  answer(raw: string): "answered" | "invalid" | "none" {
    const head = this.pending();
    if (!head) return "none";
    const result = answerOf(head.prompt, head.view.shown, raw);
    if (result === "invalid") return "invalid";
    try {
      this.deps.entry.answerPrompt(head.prompt.promptId, result);
    } catch (err) {
      if (isPromptGone(err)) return "none";
      throw err;
    }
    this.answered.add(head.prompt.promptId);
    return "answered";
  }

  /** 按钮点击：value 形如 `${promptId}:${optionId}`。 */
  answerAction(value: string): "answered" | "stale" {
    const at = value.lastIndexOf(":");
    if (at <= 0 || at === value.length - 1) return "stale";
    const promptId = value.slice(0, at);
    const optionId = value.slice(at + 1);
    const prompt = this.prompts.find((p) => p.promptId === promptId);
    if (!prompt) return "stale";
    if (!renderPrompt(prompt).shown.some((o) => o.id === optionId))
      return "stale";
    try {
      this.deps.entry.answerPrompt(promptId, { optionId });
    } catch (err) {
      if (isPromptGone(err)) return "stale";
      throw err;
    }
    this.answered.add(promptId);
    return "answered";
  }

  /** 重新展示队首弹窗（用户发了与弹窗无关的话时，网关用它提醒）。 */
  reshow(): Promise<void> {
    const head = this.pending();
    return head ? this.display(head.prompt) : Promise.resolve();
  }

  stop(): Promise<void> {
    return this.deps.entry.stop();
  }

  /** 退订、清定时器；之后不再往 IM 发任何东西。 */
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopTyping();
    this.turn = null;
    this.prompts.length = 0;
    this.answered.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.dropOutbox();
  }

  // ---- 发件队列 ----

  private enqueue(task: () => Promise<void>): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise<void>((done) => {
      this.outbox.push({ task, done });
      this.pump();
    });
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      for (;;) {
        const job = this.outbox.shift();
        if (!job) break;
        // 关闭后入队的都丢掉；已经在飞的这一条不再补发。
        if (!this.closed) {
          try {
            await job.task();
          } catch (err) {
            this.deps.log.warn("IM 发送失败", err);
          }
        }
        job.done();
      }
      this.pumping = false;
    })();
  }

  private dropOutbox(): void {
    for (const job of this.outbox.splice(0)) job.done();
  }

  /** 在发件队列的任务里用：发一条，异常吞掉，结果交给网关记账；出错就把那个错误返回给调用方。 */
  private async sendNow(out: ImOut): Promise<unknown | null> {
    if (this.closed) return null;
    try {
      const result = await this.deps.adapter.send(this.deps.peerId, out);
      this.deps.onSendResult(result);
      return null;
    } catch (err) {
      this.deps.log.warn("IM 发送失败", err);
      return err;
    }
  }

  // ---- 帧 ----

  private onFrame(frame: string): void {
    if (this.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame);
    } catch {
      return;
    }
    if (!isObject(parsed) || typeof parsed.type !== "string") return;
    const data = isObject(parsed.data) ? parsed.data : {};
    switch (parsed.type) {
      case "snapshot":
        this.onSnapshot(data);
        break;
      case "run.started":
        this.turn = this.newTurn();
        this.startTyping();
        break;
      case "run.ended":
        this.endTurn();
        break;
      case "message.started":
      case "message.ended":
      case "message.delta":
        this.onMessage(parsed.type, data);
        break;
      case "prompt.requested":
        this.onRequested(data);
        break;
      case "prompt.resolved":
        this.onResolved(data);
        break;
      case "tool.ended":
        this.onToolEnded(data);
        break;
    }
  }

  private onSnapshot(data: Record<string, unknown>): void {
    if (this.snapshotted) return;
    this.snapshotted = true;
    const list = Array.isArray(data.prompts) ? data.prompts : [];
    this.prompts.length = 0;
    for (const raw of list) {
      const prompt = promptOf(raw);
      if (prompt) this.prompts.push(prompt);
    }
    this.showHead();
  }

  // ---- 一轮的输出 ----

  private newTurn(): Turn {
    const { caps, openStream } = this.deps.adapter;
    return {
      segments: [],
      useStream: caps.stream && typeof openStream === "function",
      stream: null,
      streamed: "",
      latest: null,
      broken: false,
      flushing: null,
    };
  }

  // 订阅进来时可能正跑着（快照里 running 为真）：事件先于 run.started 到达也要接住。
  private turnOf(): Turn {
    this.turn ??= this.newTurn();
    return this.turn;
  }

  private onMessage(type: string, data: Record<string, unknown>): void {
    if (type !== "message.delta" && data.role !== "assistant") return;
    const text = typeof data.text === "string" ? data.text : "";
    const t = this.turnOf();
    if (type === "message.started") {
      t.segments.push("");
      return;
    }
    if (type === "message.delta") {
      // 思考、工具参数都不是正文。
      if (data.kind !== "text" || text === "") return;
      const last = t.segments.length - 1;
      if (last < 0) t.segments.push(text);
      else t.segments[last] = `${t.segments[last] ?? ""}${text}`;
      this.onTurnText(t);
      return;
    }
    // message.ended：data.text 是这一段的最终文字，非空就覆盖已累计的增量。
    if (text !== "") {
      const last = t.segments.length - 1;
      if (last < 0) t.segments.push(text);
      else t.segments[last] = text;
    }
    this.onTurnText(t);
  }

  private onTurnText(t: Turn): void {
    if (!t.useStream || t.broken) return;
    const prefix = streamablePrefix(turnText(t));
    // 前缀还是空串（比如只写到引用的开头）：不动流，等有文字再说。
    if (prefix === "") return;
    t.latest = prefix;
    void this.flushStream(t);
  }

  private endTurn(): void {
    this.stopTyping();
    const t = this.turn;
    this.turn = null;
    if (!t) return;
    const full = turnText(t);
    void this.enqueue(() => this.deliver(t, full));
  }

  /** 一轮的收尾：先把流的最后一份全文送出去，再按原顺序发余量（文字段与文件）。 */
  private async deliver(t: Turn, full: string): Promise<void> {
    if (t.useStream) {
      if (!t.broken) {
        t.latest = streamablePrefix(full, true);
        // 在飞的那条流式链会接着把最新全文送出去；等它落地再收尾。
        for (;;) {
          if (t.broken) break;
          if (t.flushing) {
            await t.flushing;
            continue;
          }
          if (t.latest === null || t.latest === t.streamed) break;
          await this.flushStream(t);
        }
      }
      await this.finishStream(t);
    }
    // 流里已经送出的是第一段文字的前缀：去掉它，剩下的按原顺序发；对不上就整份发（宁可重复也不丢）。
    const pieces = splitReply(full);
    const head = pieces[0];
    if (
      head?.kind === "text" &&
      t.streamed !== "" &&
      head.text.startsWith(t.streamed)
    ) {
      const rest = head.text.slice(t.streamed.length).trim();
      pieces.splice(0, 1, ...(rest === "" ? [] : [{ ...head, text: rest }]));
    }
    await this.deliverPieces(pieces);
  }

  /** 按原顺序发：文字段按上限切成几条，文件段一条一个；没有文件能力时文件换成一行文字，整段合成一条再切。 */
  private async deliverPieces(pieces: ReplyPiece[]): Promise<void> {
    const { caps } = this.deps.adapter;
    if (!caps.files) {
      const text = pieces
        .map((p) =>
          p.kind === "text"
            ? p.text
            : `文件「${labelOf(p.ref)}」请在 WebUI 里查看`,
        )
        .join("\n");
      for (const chunk of chunkText(text, caps.maxText))
        await this.sendNow({ kind: "text", text: chunk });
      return;
    }
    for (const piece of pieces) {
      if (piece.kind === "text") {
        for (const chunk of chunkText(piece.text, caps.maxText))
          await this.sendNow({ kind: "text", text: chunk });
        continue;
      }
      await this.sendFile(piece.ref);
    }
  }

  /** 读一个引用并发出去；发什么类型由文件的 mime 决定（图片 mime 发图片，其余发文件），读不到就回一句提示。 */
  private async sendFile(ref: FileRef): Promise<void> {
    const label = labelOf(ref);
    const file = await this.deps.readFile(ref);
    if (!file) {
      await this.sendNow({
        kind: "text",
        text: `没能读取文件「${label}」，请在 WebUI 里查看`,
      });
      return;
    }
    const err = await this.sendNow(
      file.mime.startsWith("image/")
        ? { kind: "image", bytes: file.bytes, name: file.name }
        : {
            kind: "file",
            bytes: file.bytes,
            name: file.name,
            mime: file.mime,
          },
    );
    // 发不出去要说一声：否则聊天里只剩前面那句文字，用户不知道文件丢了。
    if (err !== null)
      await this.sendNow({
        kind: "text",
        text: `文件「${label}」没能发出：${err instanceof Error ? err.message : String(err)}，请在 WebUI 里查看`,
      });
  }

  // 主动交付（send_file）：工具结果的末尾就是 [attach_file] 标记行，与用户消息里的附件同一套格式。
  // 只有实时帧会走到这里（快照不带工具结果），所以不会重发历史里的文件。
  private onToolEnded(data: Record<string, unknown>): void {
    if (data.toolName !== "send_file" || data.isError === true) return;
    const output = typeof data.output === "string" ? data.output : "";
    const { attachments } = splitAttachmentMarkers(output);
    if (!attachments || attachments.length === 0) return;
    const refs: FileRef[] = attachments.map((a) => ({
      host: YS_HOST,
      // 标记行里的 ./<日期>/<名> 换成 ys 上的绝对路径
      path: `/attachments/${a.path.replace(/^\.\//, "")}`,
      relative: false,
      label: a.name,
    }));
    void this.enqueue(() =>
      this.deliverPieces(refs.map((ref) => ({ kind: "file", ref }))),
    );
  }

  // ---- 流式 ----

  /** 把最新全文送进流；上一次还没结算时只留最新的一份，结算后补发。 */
  private flushStream(t: Turn): Promise<void> {
    if (t.flushing) return t.flushing;
    const run = this.drainStream(t).finally(() => {
      if (t.flushing === run) t.flushing = null;
    });
    t.flushing = run;
    return run;
  }

  private async drainStream(t: Turn): Promise<void> {
    for (;;) {
      if (t.broken || this.closed) return;
      const full = t.latest;
      if (full === null || full === t.streamed) return;
      // 流只追加：超出单条上限、前缀被改都当作降级。
      if (
        full.length > this.deps.adapter.caps.maxText ||
        !full.startsWith(t.streamed)
      ) {
        await this.degrade(t);
        return;
      }
      // 开流期间新到的增量在下一次循环里取最新的全文，不会漏。
      if (t.stream === null) {
        const open = this.deps.adapter.openStream;
        if (!open) {
          t.broken = true;
          return;
        }
        try {
          t.stream = await open.call(this.deps.adapter, this.deps.peerId);
        } catch (err) {
          this.deps.log.warn("IM 流式打开失败", err);
          t.broken = true;
          return;
        }
        continue;
      }
      t.latest = null;
      try {
        await t.stream.update(full);
      } catch (err) {
        this.deps.log.warn("IM 流式更新失败", err);
        t.broken = true;
        await this.finishStream(t);
        return;
      }
      t.streamed = full;
    }
  }

  /** 停止走流：已开的流收尾，余量留给 run.ended。 */
  private async degrade(t: Turn): Promise<void> {
    t.broken = true;
    t.latest = null;
    await this.finishStream(t);
  }

  private async finishStream(t: Turn): Promise<void> {
    const stream = t.stream;
    t.stream = null;
    if (!stream) return;
    try {
      await stream.finish();
    } catch (err) {
      this.deps.log.warn("IM 流式收尾失败", err);
    }
  }

  // ---- 「正在输入」 ----

  private startTyping(): void {
    const { caps, typing } = this.deps.adapter;
    if (!caps.typing || !typing) return;
    this.stopTyping();
    this.pingTyping();
    const timer = setInterval(
      () => this.pingTyping(),
      this.deps.typingKeepaliveMs ?? TYPING_KEEPALIVE_MS,
    );
    timer.unref?.();
    this.typingTimer = timer;
  }

  private pingTyping(): void {
    const typing = this.deps.adapter.typing;
    if (!typing) return;
    void typing.call(this.deps.adapter, this.deps.peerId).catch(() => {
      // 保活失败无所谓，下一轮还会再调。
    });
  }

  private stopTyping(): void {
    if (this.typingTimer) clearInterval(this.typingTimer);
    this.typingTimer = null;
  }

  // ---- 弹窗 ----

  private onRequested(data: Record<string, unknown>): void {
    const prompt = promptOf(data);
    if (!prompt) return;
    if (this.prompts.some((p) => p.promptId === prompt.promptId)) return;
    this.prompts.push(prompt);
    if (this.prompts.length === 1) this.showHead();
  }

  private onResolved(data: Record<string, unknown>): void {
    const promptId = typeof data.promptId === "string" ? data.promptId : "";
    if (promptId === "") return;
    const mine = this.answered.delete(promptId);
    const at = this.prompts.findIndex((p) => p.promptId === promptId);
    if (at < 0) return;
    const [prompt] = this.prompts.splice(at, 1);
    const outcome = typeof data.outcome === "string" ? data.outcome : "";
    const tail = RESOLVED_TEXT[outcome];
    if (!mine && prompt && tail !== undefined)
      void this.enqueue(async () => {
        await this.sendNow({
          kind: "text",
          text: `「${prompt.title}」${tail}`,
        });
      });
    if (at === 0) this.showHead();
  }

  private showHead(): void {
    const prompt = this.prompts[0];
    if (prompt) void this.display(prompt);
  }

  /** 展示一个弹窗：按钮画成 choices，否则一条文字；文字形式已经在 view.text 里。 */
  private display(prompt: PromptData): Promise<void> {
    const view = renderPrompt(prompt);
    const out: ImOut = this.deps.adapter.caps.buttons
      ? {
          kind: "choices",
          text: view.text,
          choices: view.choices.map((c) => ({
            value: `${prompt.promptId}:${c.value}`,
            label: c.label,
          })),
        }
      : { kind: "text", text: view.text };
    return this.enqueue(async () => {
      await this.sendNow(out);
    });
  }
}

/** 事件里的弹窗数据：缺了关键字段就当没有（其余字段由 renderPrompt 自己容错）。 */
function promptOf(raw: unknown): PromptData | null {
  if (!isObject(raw)) return null;
  if (
    typeof raw.promptId !== "string" ||
    raw.promptId === "" ||
    typeof raw.title !== "string" ||
    !Array.isArray(raw.options)
  )
    return null;
  return raw as unknown as PromptData;
}
