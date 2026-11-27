// task_* 工具在真池里的接线（schedule.md §6）：根会话有这组工具、定时运行出来的会话没有；
// 创建先弹批准卡，批准后建好、来源是这个会话；自唤醒免批准；完全允许档不问。
import { afterAll, afterEach, expect, test } from "vitest";
import { collector, waitFor } from "../../test/support/frames.js";
import {
  startStub,
  stubSessionFactory,
  testData,
  testPool,
  testPresets,
} from "../../test/support/stub.js";
import { serviceKit } from "../../test/support/task-service.js";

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

function setup() {
  // 唤醒的目标与工作区取自真池里的会话
  let poolRef: ReturnType<typeof testPool>["pool"] | null = null;
  const kit = serviceKit({
    sessionAlive: (id) => poolRef?.info(id) != null,
    workspaceExists: () => true,
  });
  const data = testData();
  const presets = testPresets(data);
  const { pool } = testPool(stubSessionFactory(stub, {}, true), data, {
    presetView: presets.view,
    modeView: presets.modeView,
    tasks: () => kit.service,
  });
  poolRef = pool;
  cleanups.push(
    () => data.close(true),
    () => pool.dispose(),
  );
  return { pool, data, ...kit };
}

// 发一句话；遇到审批弹窗按 answer 回答，返回收到的弹窗标题
async function turn(
  pool: ReturnType<typeof setup>["pool"],
  id: string,
  answer: "allow" | "deny" = "allow",
) {
  const entry = pool.get(id);
  if (!entry) throw new Error("会话不存在");
  const titles: string[] = [];
  const c = collector((f) => {
    if (f.type === "prompt.requested") {
      titles.push(f.data.title);
      entry.answerPrompt(f.data.promptId, { optionId: answer });
    }
  });
  entry.subscribe(c);
  entry.send("go");
  await waitFor(() => c.types().includes("run.ended"), "run.ended", 10_000);
  return titles;
}

const lastBody = () =>
  stub.requests.at(-1)?.body as {
    tools?: { function: { name: string } }[];
    messages: unknown[];
  };
const toolNames = () => (lastBody().tools ?? []).map((t) => t.function.name);
const lastToolResult = () => JSON.stringify(lastBody().messages.at(-1));

const nightly = {
  kind: "script",
  name: "nightly",
  cron: "0 3 * * *",
  timezone: "UTC",
  command: "echo hi",
};

test("根会话有任务工具；定时运行出来的会话没有（自动化组不装）", async () => {
  const x = setup();
  const root = await x.pool.create();
  await turn(x.pool, root.id);
  expect(toolNames()).toEqual(
    expect.arrayContaining([
      "task_create",
      "task_list",
      "task_update",
      "task_delete",
      "task_run",
    ]),
  );
  const scheduled = await x.pool.create({ taskId: "t1" });
  await turn(x.pool, scheduled.id);
  expect(toolNames().filter((n) => n.startsWith("task_"))).toEqual([]);
});

test("task_create：先弹批准卡，批准后建好，来源是这个会话；工具结果回到模型", async () => {
  const x = setup();
  const root = await x.pool.create();
  CALLS.push({ tool: "task_create", args: nightly });
  const titles = await turn(x.pool, root.id);
  expect(titles).toEqual(["创建定时任务「nightly」？"]);
  expect(x.tasks.getByName("nightly")).toMatchObject({
    origin: { by: "agent", sessionId: root.id },
    spec: { host: "local", command: "echo hi" },
  });
  expect(lastToolResult()).toContain("Created script task");
});

test("用户拒绝：任务没建，模型收到拒绝", async () => {
  const x = setup();
  const root = await x.pool.create();
  CALLS.push({ tool: "task_create", args: nightly });
  await turn(x.pool, root.id, "deny");
  expect(x.tasks.getByName("nightly")).toBeUndefined();
  expect(lastToolResult()).toContain("declined");
});

test("一次性的自唤醒不弹卡；目标是这个会话；完全允许档创建别的任务也不弹", async () => {
  const x = setup();
  const root = await x.pool.create();
  CALLS.push({
    tool: "task_create",
    args: { kind: "wake", name: "alarm", after: "2h", prompt: "look again" },
  });
  expect(await turn(x.pool, root.id)).toEqual([]);
  expect(x.tasks.getByName("alarm")?.spec).toMatchObject({
    targetSessionId: root.id,
  });

  x.data.defaults.setPermissionTier("full");
  const second = await x.pool.create();
  CALLS.length = 0;
  CALLS.push({ tool: "task_create", args: nightly });
  expect(await turn(x.pool, second.id)).toEqual([]);
  expect(x.tasks.getByName("nightly")).toBeDefined();
});

test("会话任务：没有存下来的配置时跟随默认模型，档位固定 auto", async () => {
  const x = setup();
  const root = await x.pool.create();
  CALLS.push({
    tool: "task_create",
    args: {
      kind: "session",
      name: "news",
      cron: "0 8 * * *",
      timezone: "UTC",
      prompt: "summarize",
    },
  });
  await turn(x.pool, root.id);
  expect(x.tasks.getByName("news")?.spec).toMatchObject({
    prompt: "summarize",
    config: {
      model: { mode: "follow-default" },
      capabilities: null,
      permissionTier: "auto",
    },
  });
});
