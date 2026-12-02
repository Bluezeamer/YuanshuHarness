import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import {
  blocksOf,
  clip,
  cut,
  FRAME_DATA_MAX,
  mapEvent,
  messageText,
  sanitizeData,
  TOOL_ARG_STRING_MAX,
  TOOL_RESULT_MAX,
} from "./events.js";

const ev = (e: unknown) => e as AgentSessionEvent;

describe("mapEvent", () => {
  test("运行起止与排队", () => {
    expect(mapEvent(ev({ type: "agent_start" }))).toEqual({
      type: "run.started",
      data: {},
    });
    expect(mapEvent(ev({ type: "agent_settled", aborted: true }))).toEqual({
      type: "run.ended",
      data: { aborted: true },
    });
    expect(
      mapEvent(ev({ type: "queue_update", steering: ["a"], followUp: ["b"] })),
    ).toEqual({ type: "queue.updated", data: { queue: ["a", "b"] } });
  });

  test("消息只映射 user 与 assistant，system 与 toolResult 不下发", () => {
    const m = (role: string) =>
      mapEvent(ev({ type: "message_start", message: { role, content: "hi" } }));
    expect(m("user")).toEqual({
      type: "message.started",
      data: { role: "user", text: "hi" },
    });
    expect(m("assistant")?.type).toBe("message.started");
    expect(m("system")).toBeNull();
    expect(m("toolResult")).toBeNull();
  });

  test("消息落定带到达时间 ts（ISO），开始生成时不带", () => {
    const start = mapEvent(
      ev({
        type: "message_start",
        message: { role: "assistant", content: "hi" },
      }),
    );
    expect(start?.data).not.toHaveProperty("ts");
    for (const role of ["user", "assistant"]) {
      const end = mapEvent(
        ev({ type: "message_end", message: { role, content: "hi" } }),
      );
      expect(end?.type).toBe("message.ended");
      expect(end?.data).toMatchObject({ role, text: "hi" });
      expect(end?.data.ts).toMatch(/^\d{4}-\d{2}-\d{2}T.+\.\d{3}Z$/);
    }
  });

  test("文本块拼接，思考、图片与工具调用块不进 text", () => {
    expect(
      messageText([
        { type: "text", text: "a" },
        { type: "thinking", thinking: "SECRET" },
        { type: "toolCall", id: "1", name: "t", arguments: {} },
        { type: "image", data: "xx", mimeType: "image/png" },
        { type: "text", text: "b" },
      ]),
    ).toBe("ab");
  });

  test("增量：文本与思考下发，其余增量种类不下发", () => {
    const u = (assistantMessageEvent: unknown) =>
      mapEvent(ev({ type: "message_update", assistantMessageEvent }));
    expect(u({ type: "text_delta", delta: "x" })?.data).toEqual({
      kind: "text",
      text: "x",
    });
    expect(u({ type: "thinking_delta", delta: "y" })?.data).toEqual({
      kind: "thinking",
      text: "y",
    });
    expect(u({ type: "text_start" })).toBeNull();
    const partial = {
      role: "assistant",
      content: [
        { type: "text", text: "hi" },
        { type: "toolCall", id: "c1", name: "write", arguments: {} },
      ],
    };
    expect(
      u({ type: "toolcall_start", contentIndex: 1, partial })?.data,
    ).toEqual({
      kind: "toolstart",
      toolCallId: "c1",
      toolName: "write",
      text: "",
    });
    expect(
      u({ type: "toolcall_delta", contentIndex: 1, delta: '{"pa', partial })
        ?.data,
    ).toEqual({
      kind: "toolarg",
      toolCallId: "c1",
      toolName: "write",
      text: '{"pa',
    });
    expect(u({ type: "toolcall_end", contentIndex: 1 })).toBeNull();
  });

  test("工具事件", () => {
    expect(
      mapEvent(
        ev({
          type: "tool_execution_end",
          toolCallId: "c",
          toolName: "t",
          result: { content: [{ type: "text", text: "done" }] },
          isError: false,
        }),
      ),
    ).toEqual({
      type: "tool.ended",
      data: { toolCallId: "c", toolName: "t", output: "done", isError: false },
    });
  });

  test("tool.ended 只给每张图的 mime，字节不进事件；非位图与嵌套调用的图不算", () => {
    const png = Buffer.from("png-bytes").toString("base64");
    const end = (extra: object, content: unknown[]) =>
      mapEvent(
        ev({
          type: "tool_execution_end",
          toolCallId: "c",
          toolName: "read",
          result: { content },
          isError: false,
          ...extra,
        }),
      );
    const content = [
      { type: "text", text: "Read image file [image/png]" },
      { type: "image", data: png, mimeType: "image/png" },
      { type: "image", data: png, mimeType: "image/svg+xml" },
    ];
    const data = end({}, content)?.data;
    expect(data?.images).toEqual([{ mime: "image/png" }]);
    expect(JSON.stringify(data)).not.toContain(png);
    expect(data?.output).toBe("Read image file [image/png]");
    expect(end({ parentToolCallId: "p" }, content)?.data).not.toHaveProperty(
      "images",
    );
    expect(end({}, [{ type: "text", text: "x" }])?.data).not.toHaveProperty(
      "images",
    );
  });

  test("表外事件不下发", () => {
    for (const type of [
      "turn_start",
      "turn_end",
      "compaction_start",
      "agent_end",
    ])
      expect(mapEvent(ev({ type }))).toBeNull();
  });
});

describe("工具参数与输出的头尾截断", () => {
  const head = (n: number) => "H".repeat(n);
  const tail = (n: number) => "T".repeat(n);

  test("clip：不超限原样返回；超限保留头尾，中间换成一行 KB 标记", () => {
    expect(clip("short", 10)).toBe("short");
    const out = clip(`${head(100)}${"m".repeat(4096)}${tail(100)}`, 200);
    expect(out).toBe(`${head(100)}\n… 4.0 KB truncated …\n${tail(100)}`);
  });

  test("clip：头尾两端都不切开代理对，被扣掉的字节数按 UTF-8 算", () => {
    // 头端落在高代理上、尾端落在低代理上：各退一个字符，不留半个字
    const v = `${"a".repeat(9)}😀${"m".repeat(2000)}😀${"b".repeat(9)}`;
    const out = clip(v, 20);
    const [h, , t] = out.split("\n");
    expect(h).toBe("a".repeat(9));
    expect(t).toBe("b".repeat(9));
    // 汉字一个字符三字节：扣掉 3000 个 → 8.8 KB（不是 2.9）
    expect(clip(`ab${"汉".repeat(3000)}yz`, 4)).toContain("8.8 KB truncated");
  });

  test("blocksOf：参数里的长字符串各自头尾截断，JSON 仍然合法，命令不到上限时整段保留", () => {
    const command = `set -e\n${"echo line\n".repeat(200)}`;
    const blocks = blocksOf([
      {
        type: "toolCall",
        id: "1",
        name: "bash",
        arguments: { command, host: "dev1" },
      },
      {
        type: "toolCall",
        id: "2",
        name: "write",
        arguments: {
          path: "a.txt",
          content: `${head(9000)}${"m".repeat(10000)}${tail(9000)}`,
        },
      },
    ]);
    const [bash, write] = blocks as { args: string }[];
    expect(JSON.parse(bash?.args ?? "")).toEqual({ command, host: "dev1" });
    const w = JSON.parse(write?.args ?? "") as {
      path: string;
      content: string;
    };
    expect(w.path).toBe("a.txt");
    expect(w.content.startsWith(head(TOOL_ARG_STRING_MAX / 2))).toBe(true);
    expect(w.content.endsWith(tail(TOOL_ARG_STRING_MAX / 2))).toBe(true);
    expect(w.content).toContain("KB truncated");
    expect(w.content.length).toBeLessThan(TOOL_ARG_STRING_MAX + 40);
  });

  test("tool.ended 的输出同样保留头尾（与历史投影同一个函数）", () => {
    const text = `${head(9000)}${"m".repeat(9000)}${tail(9000)}`;
    const frame = mapEvent(
      ev({
        type: "tool_execution_end",
        toolCallId: "c",
        toolName: "bash",
        result: { content: [{ type: "text", text }] },
        isError: false,
      }),
    );
    const output = (frame as unknown as { data: { output: string } }).data
      .output;
    expect(output).toBe(clip(text, TOOL_RESULT_MAX));
    expect(output.startsWith(head(10))).toBe(true);
    expect(output.endsWith(tail(10))).toBe(true);
  });
});

describe("R16 有界", () => {
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

  test("字符串截断不切开代理对", () => {
    expect(cut(`${"a".repeat(9)}😀`, 10)).toBe("a".repeat(9));
  });

  test("长字符串被截断并在顶层标记", () => {
    const r = sanitizeData({ text: "x".repeat(1000), n: 1 }, 100);
    expect(r).toEqual({ text: "x".repeat(100), n: 1, truncated: true });
  });

  test("按 UTF-8 字节判断：80 万个汉字（UTF-16 长度不大，字节超限）被兜底", () => {
    const r = sanitizeData(
      { toolCallId: "c1", result: Array.from({ length: 800_000 }, () => "汉") },
      100,
    );
    expect(bytes(r)).toBeLessThan(FRAME_DATA_MAX);
    expect(r).toMatchObject({
      toolCallId: "c1",
      omitted: true,
      truncated: true,
    });
    expect(r).not.toHaveProperty("result");
  });

  test("字节而非字符：40 万个汉字的单个字符串（UTF-16 长度未超限，UTF-8 超限）被兜底", () => {
    const r = sanitizeData(
      { toolCallId: "c", text: "汉".repeat(400_000) },
      1_000_000,
    );
    expect(bytes(r)).toBeLessThan(FRAME_DATA_MAX);
    expect(r.omitted).toBe(true);
  });

  test("宽度乘长度：200 个 256KiB 字符串被兜底", () => {
    const r = sanitizeData(
      {
        toolName: "t",
        result: Array.from({ length: 200 }, () => "y".repeat(256 * 1024)),
      },
      256 * 1024,
    );
    expect(bytes(r)).toBeLessThan(FRAME_DATA_MAX);
    expect(r.omitted).toBe(true);
  });

  test("会抛错的载荷不会让调用抛错：getter、toJSON、循环引用、Proxy", () => {
    const getter = { toolCallId: "g" };
    Object.defineProperty(getter, "boom", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    const cyc: Record<string, unknown> = { toolCallId: "c" };
    cyc.self = cyc;
    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("trap");
        },
      },
    );
    for (const raw of [
      getter,
      cyc,
      { toolCallId: "p", x: proxy },
      {
        toJSON() {
          throw new Error("t");
        },
      },
    ])
      expect(() => sanitizeData(raw as never, 100)).not.toThrow();
    expect(sanitizeData(cyc, 100)).toMatchObject({
      toolCallId: "c",
      omitted: true,
    });
  });

  test("BigInt 转字符串并受长度限制；线上形状以序列化结果为准", () => {
    const r = sanitizeData(
      { big: 10n ** 300000n, f: () => 1, toJSON: undefined },
      100,
    );
    expect(String(r.big).length).toBe(100);
    expect(r.truncated).toBe(true);
    expect(sanitizeData({ id: { toJSON: () => "wire-id" } }, 100)).toEqual({
      id: "wire-id",
    });
  });

  test("含 truncated 标记的最终 data 也不超过 FRAME_DATA_MAX（边界）", () => {
    const part = "a".repeat(262_144);
    const r = sanitizeData({ a: part, b: part, c: part, d: part }, 262_144);
    expect(bytes(r)).toBeLessThanOrEqual(FRAME_DATA_MAX);
    const edge = sanitizeData(
      { a: part, b: part, c: part, d: "x".repeat(262_144) + "y".repeat(1) },
      262_144,
    );
    expect(bytes(edge)).toBeLessThanOrEqual(FRAME_DATA_MAX);
  });

  test("紧贴上限（预留余量内）的载荷被兜底，不会在加标记后越线", () => {
    const r = sanitizeData(
      { a: "x".repeat(FRAME_DATA_MAX - 18) },
      FRAME_DATA_MAX,
    );
    expect(r.omitted).toBe(true);
  });

  test("队列条目数与长度有界", () => {
    const e = mapEvent({
      type: "queue_update",
      steering: Array.from({ length: 500 }, () => "q".repeat(5000)),
      followUp: [],
    } as never);
    const q = e?.data.queue as string[];
    expect(q).toHaveLength(100);
    expect(q[0]?.length).toBe(512);
  });
});

describe("notice", () => {
  const custom = (details?: unknown, customType = "yuanshu.subagent") => ({
    type: "message_end",
    message: { role: "custom", customType, content: "x", details },
  });
  const job = {
    id: "abc12345",
    kind: "command",
    name: "bash",
    label: "dev",
    ref: null,
    state: "done",
    exitCode: 0,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:01:00.000Z",
  };
  const goal = { event: "round", goalId: "g1", round: 1, maxRounds: 50 };

  test("带任务快照的后台任务回调发 notice（kind: job），ts 是到达时间", () => {
    const out = mapEvent(ev(custom({ job })));
    expect(out?.type).toBe("notice");
    expect(out?.data).toMatchObject({ kind: "job", job });
    expect(out?.data.ts).toMatch(/^\d{4}-\d{2}-\d{2}T.+\.\d{3}Z$/);
    // 只有落定的那一下：message_start 不下发
    expect(
      mapEvent(ev({ ...custom({ job }), type: "message_start" })),
    ).toBeNull();
  });

  test("带目标卡片的 yuanshu.goal 消息发 notice（kind: goal）", () => {
    const out = mapEvent(ev(custom({ goal }, "yuanshu.goal")));
    expect(out?.type).toBe("notice");
    expect(out?.data).toMatchObject({ kind: "goal", goal });
  });

  test("带唤醒卡片的 yuanshu.schedule 消息发 notice（kind: schedule）", () => {
    const schedule = {
      taskId: "t1",
      taskName: "nightly",
      dueAt: "2026-01-01T00:00:00.000Z",
      prompt: "check",
    };
    const out = mapEvent(ev(custom({ schedule }, "yuanshu.schedule")));
    expect(out?.type).toBe("notice");
    expect(out?.data).toMatchObject({ kind: "schedule", schedule });
    expect(
      mapEvent(ev(custom({ schedule: "x" }, "yuanshu.schedule"))),
    ).toBeNull();
  });

  test("没有快照、别的 customType、details 不是对象的都不下发", () => {
    expect(mapEvent(ev(custom()))).toBeNull();
    expect(mapEvent(ev(custom({})))).toBeNull();
    expect(mapEvent(ev(custom({ job: "x" })))).toBeNull();
    expect(mapEvent(ev(custom({ job: [job] })))).toBeNull();
    expect(mapEvent(ev(custom({ job }, "yuanshu.interrupted")))).toBeNull();
    expect(mapEvent(ev(custom({ goal: "x" }, "yuanshu.goal")))).toBeNull();
  });
});
