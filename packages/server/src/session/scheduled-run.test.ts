// 定时运行的会话端到端（schedule.md §5）：真池 + 桩模型 + 假审核方。
// 无人值守不弹窗；申诉经 request_permission 走同一个权限闸门；用户发话转正后恢复弹窗。
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, test } from "vitest";
import { collector, waitFor } from "../../test/support/frames.js";
import {
  startStub,
  stubSessionFactory,
  testData,
  testPool,
  testPresets,
} from "../../test/support/stub.js";
import type { ReviewerFactory } from "../permission/review.js";
import { DenialLog } from "../permission/scheduled.js";
import type { ModelResolver } from "../provider/resolve.js";
import type { SessionPool } from "./pool.js";

const CALLS: Array<{ tool: string; args: Record<string, unknown> }> = [];
const stub = await startStub((_n, body) => {
  const msgs = (body.messages ?? []) as Array<{ role: string }>;
  return CALLS[msgs.filter((m) => m.role === "tool").length] ?? "done";
});
afterAll(() => stub.close());

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
  CALLS.length = 0;
  stub.requests.length = 0;
});

// 假审核方：送审文字里带申诉段就放行，否则拒绝；记下每次送审的文字
function reviewer() {
  const seen: string[] = [];
  const fallbacks: unknown[] = [];
  const factory: ReviewerFactory = async (o) => {
    fallbacks.push(o.fallbackModel);
    const messages: unknown[] = [];
    return {
      messages: messages as never,
      async prompt(t: string) {
        seen.push(t);
        const decision = t.includes("## Appeal") ? "allow" : "deny";
        messages.push({
          role: "assistant",
          content: [
            {
              type: "text",
              text: JSON.stringify({ decision, risk: "low", reason: "test" }),
            },
          ],
        });
      },
      dispose() {},
    };
  };
  return { factory, seen, fallbacks };
}

async function setup(tier: "rules" | "auto") {
  const outside = mkdtempSync(path.join(tmpdir(), "yuanshu-out-"));
  const data = testData();
  const rv = reviewer();
  const denials = new DenialLog();
  const presets = testPresets(data);
  const t = testPool(stubSessionFactory(stub, {}, true), data, {
    presetView: presets.view,
    modeView: presets.modeView,
    reviewerFactory: rv.factory,
    denials,
    taskMaxMinutes: () => 7,
    // 会话自己的模型：没配审批模型时审核方退回它
    resolver: {
      default: () => ({ provider: "stub", model: "stub-model" }),
    } as unknown as ModelResolver,
  });
  cleanups.push(
    () => rmSync(outside, { recursive: true, force: true }),
    () => t.data.close(true),
    () => t.pool.dispose(),
  );
  data.defaults.setPermissionTier(tier);
  return { ...t, rv, denials, outside };
}

const turn = async (pool: SessionPool, id: string, text = "go") => {
  const entry = pool.get(id);
  if (!entry) throw new Error("会话不存在");
  const c = collector();
  entry.subscribe(c);
  entry.send(text);
  await waitFor(() => c.types().includes("run.ended"), "run.ended", 10_000);
  return c;
};

const lastBody = () =>
  stub.requests.at(-1)?.body as {
    tools?: { function: { name: string } }[];
    messages: unknown[];
  };
const toolNames = () => (lastBody().tools ?? []).map((t) => t.function.name);
const systemText = () => JSON.stringify(lastBody().messages[0]);
const results = () => JSON.stringify(lastBody().messages);
const outsideWrite = (dir: string) => {
  const f = path.join(dir, "a.txt");
  return { file: f, args: { host: "local", path: f, content: "hi" } };
};

test("「模型」档的定时会话：有 request_permission 与「定时运行」段（写明时间上限）；普通会话都没有", async () => {
  const x = await setup("auto");
  const task = await x.pool.create({ taskId: "t1" });
  await turn(x.pool, task.id);
  expect(toolNames()).toContain("request_permission");
  expect(systemText()).toContain("This is a scheduled run");
  expect(systemText()).toContain("at most 7 minutes");
  const plain = await x.pool.create();
  await turn(x.pool, plain.id);
  expect(toolNames()).not.toContain("request_permission");
  expect(systemText()).not.toContain("This is a scheduled run");
});

test("规则档的定时会话：有「定时运行」段，没有 request_permission（没有审核方可申诉）", async () => {
  const x = await setup("rules");
  const task = await x.pool.create({ taskId: "t1" });
  await turn(x.pool, task.id);
  expect(systemText()).toContain("This is a scheduled run");
  expect(systemText()).not.toContain("request_permission");
  expect(toolNames()).not.toContain("request_permission");
});

test("申诉全程：先被审核方拒绝（不弹窗）→ request_permission 带理由再申请 → 放行执行，记录标成 allowed", async () => {
  const x = await setup("auto");
  const task = await x.pool.create({ taskId: "t1" });
  const { file, args } = outsideWrite(x.outside);
  CALLS.push(
    { tool: "write", args },
    {
      tool: "request_permission",
      args: {
        tool: "write",
        arguments: args,
        intent: "write the report the task asks for",
        reason: "the task instructions name this file",
      },
    },
  );
  const c = await turn(x.pool, task.id);

  expect(c.frames.filter((f) => f.type === "prompt.requested")).toHaveLength(0);
  expect(existsSync(file)).toBe(true);
  expect(x.rv.seen).toHaveLength(2);
  expect(x.rv.seen[0]).not.toContain("## Appeal");
  expect(x.rv.seen[1]).toContain("write the report the task asks for");
  expect(x.denials.take(task.id)).toMatchObject([
    { tool: "write", appeal: "allowed" },
  ]);
});

test("没配审核方也不弹窗：规则档下规则外的动作直接拒绝，消息写明不可申诉", async () => {
  const x = await setup("rules");
  const task = await x.pool.create({ taskId: "t1" });
  const { file, args } = outsideWrite(x.outside);
  CALLS.push({ tool: "write", args });
  const c = await turn(x.pool, task.id);

  expect(c.frames.filter((f) => f.type === "prompt.requested")).toHaveLength(0);
  expect(existsSync(file)).toBe(false);
  expect(results()).toContain("cannot be appealed");
  expect(x.denials.take(task.id)).toHaveLength(1);
});

test("用户发话转正：不再无人值守，同样的动作恢复弹窗；账不再记", async () => {
  const x = await setup("rules");
  const task = await x.pool.create({ taskId: "t1" });
  const { args } = outsideWrite(x.outside);
  CALLS.push({ tool: "write", args });
  await turn(x.pool, task.id);
  expect(x.denials.take(task.id)).toHaveLength(1);

  // 上一轮留下一条工具结果：桩模型按它的条数取下一步
  CALLS.push({ tool: "write", args });
  const entry = x.pool.get(task.id);
  const c = collector();
  entry?.subscribe(c);
  await x.pool.sendUserMessage(task.id, "I am here now", []);
  await waitFor(
    () => c.frames.some((f) => f.type === "prompt.requested"),
    "prompt.requested",
    10_000,
  );
  expect(x.denials.take(task.id)).toEqual([]);
});

test("审核方的模型：定时会话没配审批模型时退回会话自己的模型，普通会话不带退回", async () => {
  const x = await setup("auto");
  const { args } = outsideWrite(x.outside);
  const task = await x.pool.create({ taskId: "t1" });
  CALLS.push({ tool: "write", args });
  await turn(x.pool, task.id);
  expect(x.rv.fallbacks).toEqual([{ provider: "stub", model: "stub-model" }]);

  CALLS.length = 0;
  stub.requests.length = 0;
  const plain = await x.pool.create();
  CALLS.push({ tool: "write", args });
  const c = collector();
  x.pool.get(plain.id)?.subscribe(c);
  x.pool.get(plain.id)?.send("go");
  await waitFor(
    () =>
      c.frames.some((f) => f.type === "prompt.requested") ||
      c.types().includes("run.ended"),
    "审核之后的弹窗或结束",
    10_000,
  );
  expect(x.rv.fallbacks).toHaveLength(2);
  expect(x.rv.fallbacks[1]).toBeUndefined();
});
