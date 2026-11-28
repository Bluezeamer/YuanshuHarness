// 聊天 ↔ 会话的连接件：注入假条目与假适配器，逐条核对 docs/model/im.md §7、§8 的行为。
import { afterEach, expect, test, vi } from "vitest";
import type { SessionEntry } from "../session/pool.js";
import type { PromptData } from "../session/prompts.js";
import { ChatLink, type FileRead, type LinkEntry } from "./link.js";
import { type FileRef, renderPrompt } from "./render.js";
import type { ImAdapter, ImCaps, ImOut, ImSendResult } from "./types.js";

// ---- 假依赖 ----

/** 池里的 PoolError 按 code 判断；测试用同形状的假错误，不拖进整个会话池。 */
class FakePoolError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const frame = (type: string, data: unknown): string =>
  JSON.stringify({
    session: "s",
    seq: 1,
    ts: "2026-01-01T00:00:00.000Z",
    type,
    data,
  });

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

/** 等异步的入队与发送跑完（真定时器：一个宏任务之后微任务都排空了）。 */
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const prompt = (
  promptId: string,
  over: Partial<PromptData> = {},
): PromptData => ({
  promptId,
  source: "question",
  title: `标题${promptId}`,
  options: [
    { id: "a", label: "甲" },
    { id: "b", label: "乙" },
  ],
  expiresAt: "2026-01-01T00:30:00.000Z",
  ...over,
});

interface StreamCall {
  updates: string[];
  finished: number;
}

interface Setup {
  caps?: Partial<ImCaps>;
  prompts?: PromptData[];
  typingKeepaliveMs?: number;
  /** 有这个就不装 openStream：caps.stream 为真但平台没给流。 */
  noOpenStream?: boolean;
  /** 有这个就不装 typing：caps.typing 为真但平台没给「正在输入」。 */
  noTyping?: boolean;
  open?(): Promise<void>;
  send?(out: ImOut, n: number): Promise<ImSendResult> | ImSendResult;
  update?(text: string, n: number): Promise<void> | void;
  typing?(): void;
  read?(ref: FileRef): FileRead | null;
}

function setup(opts: Setup = {}) {
  const sent: ImOut[] = [];
  const results: ImSendResult[] = [];
  const warnings: string[] = [];
  const typingCalls: string[] = [];
  const streams: StreamCall[] = [];
  const reads: FileRef[] = [];
  let opens = 0;
  const entry = {
    sub: null as { send(frame: string): void; close?(): void } | null,
    unsubscribed: false,
    stopped: 0,
    answered: [] as {
      promptId: string;
      a: { optionId?: unknown; text?: unknown };
    }[],
    failure: null as unknown,
  };

  const adapter: ImAdapter = {
    caps: {
      maxText: 4000,
      stream: false,
      edit: false,
      buttons: false,
      typing: false,
      files: false,
      ...opts.caps,
    },
    start: async (_on) => {},
    stop: async () => {},
    send: async (_peer, out) => {
      sent.push(out);
      return await (opts.send ?? (() => "ok"))(out, sent.length - 1);
    },
  };
  if (adapter.caps.stream && !opts.noOpenStream) {
    adapter.openStream = async () => {
      await opts.open?.();
      opens += 1;
      const call: StreamCall = { updates: [], finished: 0 };
      streams.push(call);
      return {
        update: async (full) => {
          call.updates.push(full);
          await (opts.update ?? (() => {}))(full, call.updates.length - 1);
        },
        finish: async () => {
          call.finished += 1;
        },
      };
    };
  }
  if (adapter.caps.typing && !opts.noTyping) {
    adapter.typing = async () => {
      typingCalls.push("x");
      (opts.typing ?? (() => {}))();
    };
  }

  // 条目：订阅时同步送一帧快照，之后由测试推帧；answerPrompt 可配置抛错。
  const fakeEntry: LinkEntry = {
    subscribe(sub) {
      entry.sub = sub;
      sub.send(
        frame("snapshot", { prompts: opts.prompts ?? [], running: false }),
      );
      return () => {
        entry.unsubscribed = true;
      };
    },
    stop: async () => {
      entry.stopped += 1;
    },
    answerPrompt(promptId, a) {
      if (entry.failure !== null) throw entry.failure;
      entry.answered.push({ promptId, a });
    },
  };

  const link = new ChatLink({
    adapter,
    peerId: "peer",
    entry: fakeEntry,
    onSendResult: (r) => results.push(r),
    readFile: async (ref) => {
      reads.push(ref);
      return opts.read?.(ref) ?? null;
    },
    log: { warn: (message) => warnings.push(message) },
    ...(opts.typingKeepaliveMs === undefined
      ? {}
      : { typingKeepaliveMs: opts.typingKeepaliveMs }),
  });

  return {
    link,
    entry,
    sent,
    results,
    warnings,
    typingCalls,
    streams,
    reads,
    opens: () => opens,
    push(type: string, data: unknown = {}) {
      entry.sub?.send(frame(type, data));
    },
    texts() {
      return sent.flatMap((o) => (o.kind === "text" ? [o.text] : []));
    },
  };
}

const deltas = (...texts: string[]) =>
  texts.map((text) => ["message.delta", { kind: "text", text }] as const);

afterEach(() => {
  vi.useRealTimers();
});

// ---- 帧解析 ----

test("不是 JSON、不是对象、没有 type 的帧都忽略", async () => {
  const h = setup();
  const sub = h.entry.sub;
  sub?.send("不是 JSON");
  sub?.send("[1,2,3]");
  sub?.send(JSON.stringify({ session: "s", type: 42 }));
  h.push("message.delta", { kind: "text", text: "无人认领" });
  await tick();
  expect(h.sent).toEqual([]);
});

// ---- 一轮输出（不流式） ----

test("池里的真实条目满足 LinkEntry 的形状", () => {
  // 只做编译期检查：真实的 SessionEntry 能直接当 LinkEntry 传给 ChatLink。
  const take = (e: SessionEntry): LinkEntry => e;
  expect(typeof take).toBe("function");
});

test("多段文字按空行拼接，message.ended 的最终文字覆盖增量", async () => {
  const h = setup();
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "第一段的增" });
  h.push("message.delta", { kind: "text", text: "量" });
  // 最终文字与增量不同：以它为准
  h.push("message.ended", { role: "assistant", text: "第一段定了" });
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "第二段" });
  h.push("message.ended", { role: "assistant", text: "第二段" });
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual(["第一段定了\n\n第二段"]);
});

test("只有工具调用与思考的一轮不发；用户消息不进", async () => {
  const h = setup();
  h.push("run.started", {});
  h.push("message.started", { role: "user", text: "你好" });
  h.push("message.ended", { role: "user", text: "你好" });
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "thinking", text: "想一想" });
  h.push("message.delta", { kind: "toolstart", text: "" });
  h.push("message.delta", { kind: "toolarg", text: '{"path":"/tmp"}' });
  h.push("message.ended", { role: "assistant", text: "" });
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.sent).toEqual([]);
});

test("按 caps.maxText 切分文字", async () => {
  const h = setup({ caps: { maxText: 20 } });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "汉".repeat(45) });
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual(["汉".repeat(20), "汉".repeat(20), "汉".repeat(5)]);
});

test("被中止的一轮也把已有的文字发出去", async () => {
  const h = setup();
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "写到一半" });
  h.push("run.ended", { aborted: true });
  await tick();
  expect(h.texts()).toEqual(["写到一半"]);
});

test("新一轮开头的 run.started 清掉上一轮缓冲，两边不串", async () => {
  const gate = deferred<ImSendResult>();
  const h = setup({ send: () => gate.promise });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "第一轮" });
  h.push("run.ended", { aborted: false });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "第二轮" });
  h.push("run.ended", { aborted: false });
  gate.resolve("ok");
  await tick();
  expect(h.texts()).toEqual(["第一轮", "第二轮"]);
});

// ---- 原生流式 ----

test("流式：只开一次流，update 合并成最新全文，结束时补全并收尾", async () => {
  const gate = deferred<void>();
  const updates: string[] = [];
  const h = setup({
    caps: { stream: true },
    update: (text, n) => {
      updates.push(text);
      return n === 0 ? gate.promise : undefined;
    },
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  for (const [type, data] of deltas("a", "b", "c")) h.push(type, data);
  await tick();
  expect(h.opens()).toBe(1);
  expect(updates).toEqual(["abc"]);

  // 上一次没结算：只记最新全文，不排队
  for (const [type, data] of deltas("d", "e")) h.push(type, data);
  await tick();
  expect(updates).toEqual(["abc"]);

  gate.resolve();
  await tick();
  expect(updates).toEqual(["abc", "abcde"]);

  h.push("run.ended", { aborted: false });
  await tick();
  // 最后一次 update 是完整全文，然后收尾；流里已显示全部文字，不再另发文字
  expect(updates.at(-1)).toBe("abcde");
  expect(h.streams[0]?.updates).toEqual(["abc", "abcde"]);
  expect(h.streams[0]?.finished).toBe(1);
  expect(h.texts()).toEqual([]);
});

test("流式：全文不再以已发出的为前缀就降级，收尾后发余量", async () => {
  const h = setup({ caps: { stream: true } });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "abc" });
  await tick();
  expect(h.streams[0]?.updates).toEqual(["abc"]);
  // message.ended 把这一段换成完全不同的文字：前缀被破坏
  h.push("message.ended", { role: "assistant", text: "xyz" });
  await tick();
  expect(h.streams[0]?.finished).toBe(1);
  h.push("run.ended", { aborted: false });
  await tick();
  // 流里那份收不回来了，余量整份重发（宁可重复也不丢）
  expect(h.texts()).toEqual(["xyz"]);
  expect(h.streams[0]?.updates).toEqual(["abc"]);
});

test("流式：前缀破坏后余量按不流式那条路发出", async () => {
  const h = setup({ caps: { stream: true } });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "abc" });
  await tick();
  // 换成一个更长、前缀不同的全文
  h.push("message.ended", { role: "assistant", text: "xyzxyz" });
  await tick();
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.streams[0]?.updates).toEqual(["abc"]);
  expect(h.streams[0]?.finished).toBe(1);
  // 不以已送达的为前缀：不去猜丢了几个字，整份重发
  expect(h.texts()).toEqual(["xyzxyz"]);
});

test("流式：update 抛错就降级，收尾后发全文", async () => {
  const h = setup({
    caps: { stream: true },
    update: (_text, n) => {
      if (n === 0) throw new Error("平台拒绝");
    },
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "失败就退" });
  await tick();
  expect(h.warnings.length).toBeGreaterThan(0);
  expect(h.streams[0]?.finished).toBe(1);
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual(["失败就退"]);
});

test("流式：全文超过 caps.maxText 就降级并切分余量", async () => {
  const h = setup({ caps: { stream: true, maxText: 20 } });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "汉".repeat(25) });
  await tick();
  expect(h.streams[0]).toBeUndefined();
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual(["汉".repeat(20), "汉".repeat(5)]);
});

test("流式：openStream 抛错也算降级", async () => {
  const h = setup({
    caps: { stream: true },
    open: async () => {
      throw new Error("打不开");
    },
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "打开失败" });
  await tick();
  expect(h.opens()).toBe(0);
  expect(h.warnings.length).toBe(1);
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual(["打开失败"]);
});

test("caps.stream 为真但没有 openStream：按不流式发", async () => {
  const h = setup({ caps: { stream: true }, noOpenStream: true });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "没有流" });
  await tick();
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual(["没有流"]);
});

test("流式：开流 / update 在飞时到来的 run.ended 等落地后才收尾", async () => {
  const gate = deferred<void>();
  const updates: string[] = [];
  const h = setup({
    caps: { stream: true },
    update: (text) => {
      updates.push(text);
      return gate.promise;
    },
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "ab" });
  await tick();
  h.push("run.ended", { aborted: false });
  await tick();
  // run.ended 到了，但那条 update 还没结算：流不能收尾
  expect(h.streams[0]?.finished).toBe(0);
  gate.resolve();
  await tick();
  expect(updates).toEqual(["ab"]);
  expect(h.streams[0]?.finished).toBe(1);
});

test("流式：流里只送第一个引用之前的文字，其余按原顺序补发", async () => {
  const h = setup({
    caps: { stream: true, files: true },
    read: () => ({
      bytes: Buffer.from("img"),
      name: "a.png",
      mime: "image/png",
    }),
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", {
    kind: "text",
    text: "文字A\n\n![](file:/tmp/a.png)\n\n文字B",
  });
  h.push("run.ended", { aborted: false });
  await tick();
  // 流里只有文字A，引用的原文从没进过流
  expect(h.streams[0]?.updates).toEqual(["文字A"]);
  expect(h.streams[0]?.finished).toBe(1);
  expect(h.sent).toEqual([
    { kind: "image", bytes: Buffer.from("img"), name: "a.png" },
    { kind: "text", text: "文字B" },
  ]);
});

test("流式：引用还没写完时，它的原文不进流", async () => {
  const h = setup({
    caps: { stream: true, files: true },
    read: () => ({
      bytes: Buffer.from("img"),
      name: "a.png",
      mime: "image/png",
    }),
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "文字A\n\n" });
  h.push("message.delta", { kind: "text", text: "![图](file:/tmp/a.png)" });
  await tick();
  // 流里只有文字A：引用那半截一直扣着，写完也不补进流
  expect(h.streams[0]?.updates).toEqual(["文字A"]);
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.streams[0]?.updates).toEqual(["文字A"]);
  expect(h.sent).toEqual([
    { kind: "image", bytes: Buffer.from("img"), name: "a.png" },
  ]);
});

test("流式：最后一行以 ] 结尾也整段进流，不拆出第二条消息", async () => {
  const h = setup({ caps: { stream: true } });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "正文\n\n> 提示：见 [说明]" });
  await tick();
  // 写的过程中末尾的 [说明] 还可能是引用的开头，先扣着
  expect(h.streams[0]?.updates).toEqual(["正文\n\n> 提示：见"]);
  h.push("run.ended", { aborted: false });
  await tick();
  // 写完了它就是普通文字：补进流里，没有余量要另发
  expect(h.streams[0]?.updates).toEqual([
    "正文\n\n> 提示：见",
    "正文\n\n> 提示：见 [说明]",
  ]);
  expect(h.streams[0]?.finished).toBe(1);
  expect(h.sent).toEqual([]);
});

// ---- send_file（主动交付） ----

/** send_file 的工具结果：一句说明 + 最后一行 [attach_file] 标记（跨端契约）。 */
const sendFileFrame = (o: {
  name?: string;
  isError?: boolean;
  output?: string;
}) =>
  [
    "tool.ended",
    {
      toolCallId: "t1",
      toolName: o.name ?? "send_file",
      isError: o.isError ?? false,
      output:
        o.output ??
        'Delivered "a.png" (2 B) to the user.\n[attach_file] host="ys" path="/attachments/2026-11-16/ab12cd34-a.png" (image/png, 2 B)',
    },
  ] as const;

test("tool.ended（send_file、带标记行）：适配器收到文件，类型由 mime 定", async () => {
  const h = setup({
    caps: { files: true },
    read: () => ({
      bytes: Buffer.from("img"),
      name: "a.png",
      mime: "image/png",
    }),
  });
  h.push(...sendFileFrame({}));
  await tick();
  // 地址是 ys 上的绝对路径，展示名取标记行里的名字
  expect(h.reads).toEqual([
    {
      host: "ys",
      path: "/attachments/2026-11-16/ab12cd34-a.png",
      relative: false,
      label: "a.png",
    },
  ]);
  expect(h.sent).toEqual([
    { kind: "image", bytes: Buffer.from("img"), name: "a.png" },
  ]);

  // 同一个工具交付 pdf：仍然是 link 引用，按 mime 发成文件
  const pdf = setup({
    caps: { files: true },
    read: () => ({
      bytes: Buffer.from("pdf"),
      name: "a.pdf",
      mime: "application/pdf",
    }),
  });
  pdf.push(
    ...sendFileFrame({
      output:
        'Delivered "a.pdf" (3 B) to the user.\n[attach_file] host="ys" path="/attachments/2026-11-16/ab12cd34-a.pdf" (application/pdf, 3 B)',
    }),
  );
  await tick();
  expect(pdf.sent).toEqual([
    {
      kind: "file",
      bytes: Buffer.from("pdf"),
      name: "a.pdf",
      mime: "application/pdf",
    },
  ]);
});

test("tool.ended：多个文件按标记行的顺序发", async () => {
  const h = setup({
    caps: { files: true },
    read: (ref) =>
      ref.path.endsWith(".png")
        ? { bytes: Buffer.from("img"), name: "a.png", mime: "image/png" }
        : { bytes: Buffer.from("pdf"), name: "b.pdf", mime: "application/pdf" },
  });
  h.push(
    ...sendFileFrame({
      output:
        'Delivered "a.png" and "b.pdf".\n[attach_file] host="ys" path="/attachments/2026-11-16/a.png" (image/png, 2 B)\n[attach_file] host="ys" path="/attachments/2026-11-16/b.pdf" (application/pdf, 3 B)',
    }),
  );
  await tick();
  expect(h.reads.map((r) => r.label)).toEqual(["a.png", "b.pdf"]);
  expect(h.sent.map((o) => o.kind)).toEqual(["image", "file"]);
});

test("tool.ended：isError、别的工具名、没有标记行都不发", async () => {
  const h = setup({ caps: { files: true }, read: () => null });
  h.push(...sendFileFrame({ isError: true }));
  h.push(...sendFileFrame({ name: "read" }));
  h.push(
    ...sendFileFrame({
      output: 'Delivered "a.png" (2 B) to the user.\n[attach_file] 写坏了',
    }),
  );
  await tick();
  expect(h.sent).toEqual([]);
  expect(h.reads).toEqual([]);
});

test("tool.ended：caps.files 为假发一句提示，读不到文件也发提示", async () => {
  const text = setup();
  text.push(...sendFileFrame({}));
  await tick();
  expect(text.texts()).toEqual(["文件「a.png」请在 WebUI 里查看"]);
  expect(text.reads).toEqual([]);

  const gone = setup({ caps: { files: true } });
  gone.push(...sendFileFrame({}));
  await tick();
  expect(gone.texts()).toEqual(["没能读取文件「a.png」，请在 WebUI 里查看"]);
});

// ---- 文件 ----

test("图文按原顺序分段发；图片还是文件由 mime 定，不看 Markdown 写法", async () => {
  const h = setup({
    caps: { files: true },
    read: (ref) =>
      ref.path.endsWith(".png")
        ? { bytes: Buffer.from("img"), name: "a.png", mime: "image/png" }
        : { bytes: Buffer.from("pdf"), name: "b.pdf", mime: "application/pdf" },
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  // 图片写法指向 pdf、链接写法指向 png：类型仍由 mime 定；顺序仍是原文的顺序
  h.push("message.delta", {
    kind: "text",
    text: "文字A\n\n![](file:dev1:/tmp/a.pdf)\n\n文字B\n\n[报告](file:/tmp/b.png)",
  });
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.sent).toEqual([
    { kind: "text", text: "文字A" },
    {
      kind: "file",
      bytes: Buffer.from("pdf"),
      name: "b.pdf",
      mime: "application/pdf",
    },
    { kind: "text", text: "文字B\n\n报告" },
    { kind: "image", bytes: Buffer.from("img"), name: "a.png" },
  ]);
});

test("非流式：文字 / 图片 / 文字 依次发出", async () => {
  const h = setup({
    caps: { files: true },
    read: () => ({
      bytes: Buffer.from("img"),
      name: "a.png",
      mime: "image/png",
    }),
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", {
    kind: "text",
    text: "文字A\n\n![](file:/tmp/a.png)\n\n文字B",
  });
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.sent).toEqual([
    { kind: "text", text: "文字A" },
    { kind: "image", bytes: Buffer.from("img"), name: "a.png" },
    { kind: "text", text: "文字B" },
  ]);
});

test("媒体发送失败要回一句原因（失败本身仍只记日志）", async () => {
  const h = setup({
    caps: { files: true },
    read: () => ({
      bytes: Buffer.from("img"),
      name: "a.png",
      mime: "image/png",
    }),
    send: (out) => {
      if (out.kind === "image")
        throw new Error(
          "QQ 平台拒绝了这次发送：富媒体文件格式不支持（850019）",
        );
      return "ok";
    },
  });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", {
    kind: "text",
    text: "文字A\n\n![](file:/tmp/a.png)",
  });
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual([
    "文字A",
    "文件「a.png」没能发出：QQ 平台拒绝了这次发送：富媒体文件格式不支持（850019），请在 WebUI 里查看",
  ]);
  expect(h.warnings).toEqual(["IM 发送失败"]);
});

test("读不到文件时发一句文字，label 为空用路径末段", async () => {
  const h = setup({ caps: { files: true } });
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", { kind: "text", text: "![](file:/tmp/dir/pic.png)" });
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual(["没能读取文件「pic.png」，请在 WebUI 里查看"]);
});

test("caps.files 为假：文件换成一行文字，与相邻文字合并成一条，不读文件", async () => {
  const h = setup();
  h.push("run.started", {});
  h.push("message.started", { role: "assistant", text: "" });
  h.push("message.delta", {
    kind: "text",
    text: "文字A\n\n![](file:/tmp/a.png)\n\n文字B\n\n[报告](file:/tmp/b.pdf)",
  });
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.texts()).toEqual([
    "文字A\n文件「a.png」请在 WebUI 里查看\n文字B\n\n报告\n文件「报告」请在 WebUI 里查看",
  ]);
  expect(h.reads).toEqual([]);
});

test("没有文字也没有 refs 的一轮什么都不发", async () => {
  const h = setup();
  h.push("run.started", {});
  h.push("run.ended", { aborted: false });
  await tick();
  expect(h.sent).toEqual([]);
});

// ---- 「正在输入」 ----

test("typing：立刻调一次，按间隔保活，轮结束与 dispose 都清掉", async () => {
  vi.useFakeTimers();
  const h = setup({ caps: { typing: true }, typingKeepaliveMs: 1000 });
  h.push("run.started", {});
  await vi.advanceTimersByTimeAsync(0);
  expect(h.typingCalls.length).toBe(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.typingCalls.length).toBe(3);
  h.push("run.ended", { aborted: false });
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.typingCalls.length).toBe(3);

  h.push("run.started", {});
  await vi.advanceTimersByTimeAsync(0);
  expect(h.typingCalls.length).toBe(4);
  h.link.dispose();
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.typingCalls.length).toBe(4);
});

test("typing：caps.typing 为假、或平台没给 typing 就不调；抛错吞掉", async () => {
  vi.useFakeTimers();
  const quiet = setup();
  quiet.push("run.started", {});
  await vi.advanceTimersByTimeAsync(1000);
  expect(quiet.typingCalls).toEqual([]);

  const noMethod = setup({ caps: { typing: true }, noTyping: true });
  noMethod.push("run.started", {});
  await vi.advanceTimersByTimeAsync(1000);
  expect(noMethod.typingCalls).toEqual([]);

  const h = setup({
    caps: { typing: true },
    typing: () => {
      throw new Error("平台不认");
    },
  });
  h.push("run.started", {});
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.typingCalls.length).toBe(1);
  expect(h.warnings).toEqual([]);
});

// ---- 弹窗队列 ----

test("首帧快照的弹窗入队，队首按按钮形式展示；之后的快照忽略", async () => {
  const h = setup({
    caps: { buttons: true },
    prompts: [prompt("p1"), prompt("p2")],
  });
  await tick();
  const view = renderPrompt(prompt("p1"));
  expect(h.sent).toEqual([
    {
      kind: "choices",
      text: view.text,
      choices: [
        { value: "p1:a", label: "甲" },
        { value: "p1:b", label: "乙" },
      ],
    },
  ]);
  expect(h.link.pending()?.prompt.promptId).toBe("p1");

  h.push("snapshot", { prompts: [prompt("p3")], running: false });
  await tick();
  expect(h.link.pending()?.prompt.promptId).toBe("p1");
  expect(h.sent.length).toBe(1);
});

test("caps.buttons 为假时弹窗只发一条文字，文字形式就在里面", async () => {
  const p1 = prompt("p1");
  const h = setup({ prompts: [p1] });
  await tick();
  expect(h.sent).toEqual([{ kind: "text", text: renderPrompt(p1).text }]);
  expect(h.texts()[0]).toContain("1. 甲");
});

test("prompt.requested 去重、成为队首才展示；resolved 出队后展示新队首", async () => {
  const h = setup();
  h.push("prompt.requested", prompt("p1"));
  h.push("prompt.requested", prompt("p1"));
  await tick();
  expect(h.sent.length).toBe(1);
  expect(h.link.pending()?.prompt.promptId).toBe("p1");

  h.push("prompt.requested", prompt("p2"));
  await tick();
  expect(h.sent.length).toBe(1);

  // 自己答的，不出队（等 prompt.resolved）；resolved 到达才出队并展示下一个
  expect(h.link.answer("1")).toBe("answered");
  expect(h.link.pending()?.prompt.promptId).toBe("p1");
  h.push("prompt.resolved", {
    promptId: "p1",
    outcome: "answered",
    optionId: "a",
  });
  await tick();
  expect(h.link.pending()?.prompt.promptId).toBe("p2");
  expect(h.sent.length).toBe(2);
  expect(h.texts().at(-1)).toBe(renderPrompt(prompt("p2")).text);
});

test("answer：没有队首、解析不了、已被别处答掉三种结果", async () => {
  const h = setup();
  expect(h.link.answer("1")).toBe("none");

  h.push("prompt.requested", prompt("p1"));
  expect(h.link.answer("瞎答")).toBe("invalid");
  expect(h.entry.answered).toEqual([]);

  expect(h.link.answer("2")).toBe("answered");
  expect(h.entry.answered).toEqual([{ promptId: "p1", a: { optionId: "b" } }]);

  h.entry.failure = new FakePoolError("prompt_resolved");
  expect(h.link.answer("1")).toBe("none");
  h.entry.failure = new FakePoolError("prompt_unknown");
  expect(h.link.answer("1")).toBe("none");
  // 其他异常往上抛
  h.entry.failure = new Error("别的错");
  expect(() => h.link.answer("1")).toThrow("别的错");
});

test("answer：有待输入框的提问把文字当答复", async () => {
  const h = setup();
  h.push("prompt.requested", prompt("q", { options: [], input: "text" }));
  expect(h.link.answer("这就是答案")).toBe("answered");
  expect(h.entry.answered).toEqual([
    { promptId: "q", a: { text: "这就是答案" } },
  ]);
});

test("answer：审批的 /approve 与 /deny 理由", async () => {
  const h = setup();
  h.push(
    "prompt.requested",
    prompt("p", {
      source: "approval",
      options: [
        { id: "allow", label: "仅此次通过" },
        { id: "deny", label: "拒绝" },
        { id: "remember", label: "通过并记住" },
      ],
      input: "text",
    }),
  );
  expect(h.link.answer("/approve")).toBe("answered");
  expect(h.entry.answered).toEqual([
    { promptId: "p", a: { optionId: "allow" } },
  ]);
});

test("answerAction：对得上任一弹窗就作答，对不上与已处理都是 stale", async () => {
  const h = setup();
  h.push("prompt.requested", prompt("p1"));
  h.push("prompt.requested", prompt("p2"));

  expect(h.link.answerAction("p2:b")).toBe("answered");
  expect(h.entry.answered).toEqual([{ promptId: "p2", a: { optionId: "b" } }]);

  expect(h.link.answerAction("p9:a")).toBe("stale");
  expect(h.link.answerAction("p1:remember")).toBe("stale");
  expect(h.link.answerAction("p1")).toBe("stale");
  expect(h.link.answerAction("p1:")).toBe("stale");
  expect(h.link.answerAction(":a")).toBe("stale");

  h.entry.failure = new FakePoolError("prompt_resolved");
  expect(h.link.answerAction("p1:a")).toBe("stale");
  h.entry.failure = null;

  h.push("prompt.resolved", { promptId: "p2", outcome: "answered" });
  expect(h.link.answerAction("p2:a")).toBe("stale");
});

test("解决提示：timeout / cancelled / answered 三种，自己答的不提示", async () => {
  const h = setup({ caps: { buttons: true } });

  h.push("prompt.requested", prompt("t"));
  h.push("prompt.resolved", { promptId: "t", outcome: "timeout" });
  await tick();
  expect(h.texts()).toEqual(["「标题t」超时了，按拒绝处理"]);

  h.push("prompt.requested", prompt("c"));
  h.push("prompt.resolved", { promptId: "c", outcome: "cancelled" });
  await tick();
  expect(h.texts().at(-1)).toBe("「标题c」已取消");

  h.push("prompt.requested", prompt("a"));
  h.push("prompt.resolved", { promptId: "a", outcome: "answered" });
  await tick();
  expect(h.texts().at(-1)).toBe("「标题a」已在别处处理");

  // 自己答的：不再提示
  const before = h.sent.length;
  h.push("prompt.requested", prompt("m"));
  await tick();
  expect(h.link.answer("1")).toBe("answered");
  h.push("prompt.resolved", {
    promptId: "m",
    outcome: "answered",
    optionId: "a",
  });
  await tick();
  expect(h.sent.length).toBe(before + 1);
});

test("resolved 的弹窗不在队列里就不出提示", async () => {
  const h = setup();
  h.push("prompt.resolved", { promptId: "不认识", outcome: "timeout" });
  await tick();
  expect(h.sent).toEqual([]);
});

test("reshow：有队首再展示一次，没有就什么都不发", async () => {
  const h = setup();
  await h.link.reshow();
  await tick();
  expect(h.sent).toEqual([]);

  h.push("prompt.requested", prompt("p1"));
  await tick();
  await h.link.reshow();
  await tick();
  expect(h.sent.length).toBe(2);
  expect(h.sent[0]).toEqual(h.sent[1]);
});

// ---- 发送通道 ----

test("发件串行：前一条结算后才发下一条", async () => {
  const gate = deferred<ImSendResult>();
  const h = setup({
    caps: { buttons: true },
    prompts: [prompt("p1"), prompt("p2")],
    send: () => gate.promise,
  });
  await tick();
  // p1 的展示一直挂着
  expect(h.sent.length).toBe(1);

  h.push("prompt.resolved", { promptId: "p1", outcome: "answered" });
  await tick();
  // p1 的展示没结算：第二条（p2 的展示）还在队列里
  expect(h.sent.length).toBe(1);
  expect(h.link.pending()?.prompt.promptId).toBe("p2");

  gate.resolve("ok");
  await tick();
  // 串行地发出 p1 的提示、p2 的展示
  expect(h.sent.length).toBe(3);
  expect(h.results).toEqual(["ok", "ok", "ok"]);
});

test("send 抛异常：记一笔、丢掉这一条，后面的照发", async () => {
  const h = setup({
    send: (_out, n) => {
      if (n === 0) throw new Error("网络断了");
      return "ok";
    },
  });
  h.push("prompt.requested", prompt("p1"));
  h.push("prompt.resolved", { promptId: "p1", outcome: "cancelled" });
  await tick();
  expect(h.sent.length).toBe(2);
  expect(h.warnings.length).toBe(1);
  // 被吞掉的一条不记账，后面那条照记
  expect(h.results).toEqual(["ok"]);
});

test("blocked 与 ok 都记账，blocked 之后照常尝试其余发送", async () => {
  const h = setup({ send: (_out, n) => (n === 0 ? "blocked" : "ok") });
  h.push("prompt.requested", prompt("p1"));
  h.push("prompt.resolved", { promptId: "p1", outcome: "cancelled" });
  await tick();
  expect(h.sent.length).toBe(2);
  expect(h.results).toEqual(["blocked", "ok"]);
});

// ---- 生命周期 ----

test("dispose：退订、丢弃没发的、之后不再输出", async () => {
  const gate = deferred<ImSendResult>();
  const h = setup({
    caps: { buttons: true },
    prompts: [prompt("p1"), prompt("p2")],
    send: () => gate.promise,
  });
  await tick();
  expect(h.sent.length).toBe(1);

  h.push("prompt.resolved", { promptId: "p1", outcome: "answered" });
  await tick();
  expect(h.link.pending()?.prompt.promptId).toBe("p2");

  h.link.dispose();
  expect(h.entry.unsubscribed).toBe(true);
  gate.resolve("ok");
  await tick();
  // p2 的展示在 dispose 时还没发：丢掉
  expect(h.sent.length).toBe(1);
  expect(h.link.pending()).toBeNull();

  h.push("run.started", {});
  h.push("prompt.requested", prompt("p3"));
  h.push("message.delta", { kind: "text", text: "关掉之后" });
  await tick();
  expect(h.sent.length).toBe(1);
  await h.link.reshow();
  await tick();
  expect(h.sent.length).toBe(1);
});

test("stop 转调 entry.stop", async () => {
  const h = setup();
  await h.link.stop();
  expect(h.entry.stopped).toBe(1);
});
