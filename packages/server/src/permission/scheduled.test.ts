// 定时运行的拒绝与申诉（schedule.md §5）：账本的记法，以及权限闸门对三类拒绝的处理。
import { describe, expect, test } from "vitest";
import type { ReviewVerdict } from "./extension.js";
import { permissionExtension } from "./extension.js";
import {
  callKey,
  DENIALS_MAX,
  DenialLog,
  scheduledRefusal,
} from "./scheduled.js";
import { dirAt, locateAt } from "./testkit.js";
import type { Tier } from "./tier.js";

describe("账本", () => {
  const d = { tool: "bash", summary: "make build", reason: "no" };

  test("同一个调用不因参数顺序不同被当成两个", () => {
    expect(callKey("bash", { a: 1, b: { c: 2, d: 3 } })).toBe(
      callKey("bash", { b: { d: 3, c: 2 }, a: 1 }),
    );
    expect(callKey("bash", { a: 1 })).not.toBe(callKey("write", { a: 1 }));
  });

  test("被拒记一条；申诉通过把它标成 allowed，申诉被拒标成 denied", () => {
    const log = new DenialLog().forSession("s1");
    log.refused(d, "k1");
    log.refused({ ...d, summary: "other" }, "k2");
    log.appealEnded(d, "k1", "allowed");
    log.appealEnded({ ...d, summary: "other" }, "k2", "denied");
    const all = [...takeFrom(log)];
    expect(all.map((x) => [x.summary, x.appeal])).toEqual([
      ["make build", "allowed"],
      ["other", "denied"],
    ]);
  });

  test("没有先前被拒的记录：申诉被拒才记一条，申诉通过什么都不记", () => {
    const logs = new DenialLog();
    const log = logs.forSession("s1");
    log.appealEnded(d, "k1", "allowed");
    expect(logs.take("s1")).toEqual([]);
    logs.forSession("s1").appealEnded(d, "k1", "denied");
    expect(logs.take("s1")).toEqual([{ ...d, appeal: "denied" }]);
  });

  test("申诉名额：同一个调用只能用一次", () => {
    const log = new DenialLog().forSession("s1");
    expect(log.useAppeal("k1")).toBe(true);
    expect(log.useAppeal("k1")).toBe(false);
    expect(log.useAppeal("k2")).toBe(true);
  });

  test("申诉文字按 request_permission 的调用 id 取回", () => {
    const log = new DenialLog().forSession("s1");
    log.open("call-1", { intent: "i", reason: "r" });
    expect(log.appealOf("call-1")).toEqual({ intent: "i", reason: "r" });
    expect(log.appealOf("call-2")).toBeUndefined();
    expect(log.appealOf(undefined)).toBeUndefined();
  });

  test("take 取走并清空；至多记 50 条", () => {
    const logs = new DenialLog();
    const log = logs.forSession("s1");
    for (let i = 0; i < DENIALS_MAX + 5; i++) log.refused(d);
    expect(logs.take("s1")).toHaveLength(DENIALS_MAX);
    expect(logs.take("s1")).toEqual([]);
  });

  // 账本的 denials 只经 take 取出
  function takeFrom(log: ReturnType<DenialLog["forSession"]>) {
    return (log as unknown as { denials: unknown[] }).denials as Array<{
      summary: string;
      appeal: string;
    }>;
  }
});

describe("被拒消息", () => {
  test("三种说法：能申诉、申诉已用过、不可申诉", () => {
    expect(scheduledRefusal("why", "appealable")).toContain(
      "request_permission",
    );
    expect(scheduledRefusal("why", "appealed")).toContain("already been used");
    const final = scheduledRefusal("why", "final");
    expect(final).toContain("cannot be appealed");
    expect(final).not.toContain("call request_permission");
    for (const kind of ["appealable", "appealed", "final"] as const)
      expect(scheduledRefusal("because X", kind)).toContain("because X");
  });
});

describe("权限闸门", () => {
  function harness(o: {
    tier?: Tier;
    verdicts?: ReviewVerdict[];
    scheduled?: boolean;
  }) {
    const logs = new DenialLog();
    const run = logs.forSession("s1");
    const reviews: Array<{ appeal?: unknown; unattended?: boolean }> = [];
    const verdicts = [...(o.verdicts ?? [])];
    const audits: Array<{ detail: Record<string, unknown> }> = [];
    let handler: ((e: unknown) => Promise<unknown>) | undefined;
    const tier = o.tier ?? "auto";
    permissionExtension({
      directoryCtx: dirAt("/tmp/ws", { tier }),
      locate: locateAt("/tmp/ws", { tier }),
      tier: () => tier,
      ask: async () => ({ outcome: "answered", optionId: "allow" }) as never,
      unattended: true,
      ...(o.scheduled === false ? {} : { run }),
      review: async (call) => {
        reviews.push(call);
        return verdicts.shift() ?? { decision: "allow" };
      },
      audit: (rec) => audits.push(rec),
    })({
      on: (_n: string, h: (e: unknown) => Promise<unknown>) => {
        handler = h;
      },
    } as never);
    const call = (
      input: Record<string, unknown>,
      extra: {
        toolCallId?: string;
        parentToolCallId?: string;
        tool?: string;
      } = {},
    ) =>
      handler?.({
        toolName: extra.tool ?? "bash",
        toolCallId: extra.toolCallId ?? "c1",
        ...(extra.parentToolCallId
          ? { parentToolCallId: extra.parentToolCallId }
          : {}),
        input,
      }) as Promise<{ block?: boolean; reason?: string } | undefined>;
    return { logs, run, reviews, audits, call };
  }

  const build = { command: "make build" };

  test("审核方拒绝：告诉模型可以申诉，记一条被拒", async () => {
    const h = harness({
      verdicts: [{ decision: "deny", reason: "touches prod" }],
    });
    const r = await h.call(build);
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("touches prod");
    expect(r?.reason).toContain("request_permission");
    expect(h.reviews[0]?.unattended).toBe(true);
    expect(h.logs.take("s1")).toMatchObject([
      { tool: "bash", summary: "make build", appeal: "none" },
    ]);
  });

  test("审核方拿不准（ask）：无人值守当拒绝，同样可以申诉", async () => {
    const h = harness({ verdicts: [{ decision: "ask", reason: "unsure" }] });
    const r = await h.call(build);
    expect(r?.reason).toContain("request_permission");
    expect(h.logs.take("s1")).toHaveLength(1);
  });

  test("必须有人在场的动作（root shell）：不送审，不可申诉", async () => {
    const h = harness({});
    const r = await h.call({ command: "sudo -s" });
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("cannot be appealed");
    expect(h.reviews).toEqual([]);
    expect(h.logs.take("s1")).toHaveLength(1);
  });

  test("规则档没有审核方：不可申诉", async () => {
    const h = harness({ tier: "rules" });
    const r = await h.call(build);
    expect(r?.reason).toContain("cannot be appealed");
    expect(h.reviews).toEqual([]);
  });

  test("申诉：带着陈述送审，通过后放行并把先前的被拒标成 allowed", async () => {
    const h = harness({
      verdicts: [{ decision: "deny", reason: "no" }, { decision: "allow" }],
    });
    await h.call(build);
    h.run.open("p1", {
      intent: "build the report",
      reason: "the task says so",
    });
    const r = await h.call(build, { toolCallId: "c2", parentToolCallId: "p1" });
    expect(r).toBeUndefined();
    expect(h.reviews[1]?.appeal).toEqual({
      intent: "build the report",
      reason: "the task says so",
    });
    expect(h.logs.take("s1")).toMatchObject([{ appeal: "allowed" }]);
  });

  test("申诉被拒是终局：消息不再给申诉机会；同一个调用再申诉不送审", async () => {
    const h = harness({
      verdicts: [
        { decision: "deny", reason: "no" },
        { decision: "deny", reason: "still no" },
      ],
    });
    await h.call(build);
    h.run.open("p1", { intent: "i", reason: "r" });
    const second = await h.call(build, {
      toolCallId: "c2",
      parentToolCallId: "p1",
    });
    expect(second?.reason).toContain("already been used");
    expect(second?.reason).not.toContain("call request_permission");
    h.run.open("p2", { intent: "i", reason: "r again" });
    const third = await h.call(build, {
      toolCallId: "c3",
      parentToolCallId: "p2",
    });
    expect(third?.reason).toContain("was already appealed");
    expect(h.reviews).toHaveLength(2);
    expect(h.logs.take("s1")).toMatchObject([{ appeal: "denied" }]);
  });

  test("模型预判会被拒、第一次就申诉：被拒才记一条", async () => {
    const h = harness({ verdicts: [{ decision: "deny", reason: "no" }] });
    h.run.open("p1", { intent: "i", reason: "r" });
    const r = await h.call(build, { parentToolCallId: "p1" });
    expect(r?.reason).toContain("already been used");
    expect(h.logs.take("s1")).toMatchObject([{ appeal: "denied" }]);
  });

  test("没有定时运行的账（子会话或已转正）：仍是原来的拒绝文字", async () => {
    const h = harness({
      scheduled: false,
      verdicts: [{ decision: "ask", reason: "unsure" }],
    });
    const r = await h.call(build);
    expect(r?.reason).toContain("A subagent has no human approval channel");
    expect(h.logs.take("s1")).toEqual([]);
  });
});
