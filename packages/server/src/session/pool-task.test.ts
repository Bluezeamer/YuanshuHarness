// 定时任务会话在池里的行为（schedule.md §2、§4）：不进普通列表、不走设备推送、没有提问工具，
// 用户发话后转正；一轮结束报给调度器挂进来的钩子。
import { afterAll, afterEach, expect, test } from "vitest";
import { collector, waitFor } from "../../test/support/frames.js";
import {
  startStub,
  stubSessionFactory,
  type TestData,
  testPool,
} from "../../test/support/stub.js";
import type { ModeView } from "./delivery.js";
import type { SessionPool } from "./pool.js";

const stub = await startStub(() => "done");
afterAll(() => stub.close());

let pool: SessionPool;
let data: TestData;
afterEach(() => {
  pool?.dispose();
  data?.close();
  stub.requests.length = 0;
});

const READ_ONLY: ModeView = {
  id: "m-ro",
  name: "ReadOnly",
  text: "Only read, never write.",
  userText: "",
  ops: { limit: ["tool:read"], add: [], remove: [] },
};

function boot(
  wrap: (
    f: ReturnType<typeof stubSessionFactory>,
  ) => ReturnType<typeof stubSessionFactory> = (f) => f,
) {
  const t = testPool(wrap(stubSessionFactory(stub, {}, true)), undefined, {
    modeView: (id) => (id === READ_ONLY.id ? READ_ONLY : null),
  });
  pool = t.pool;
  data = t.data;
}

const run = async (id: string, text: string) => {
  const entry = pool.get(id);
  if (!entry) throw new Error("会话不存在");
  const c = collector();
  entry.subscribe(c);
  entry.send(text);
  await waitFor(() => c.types().includes("run.ended"), "run.ended", 10_000);
};

const toolNames = (): string[] => {
  const body = stub.requests.at(-1)?.body as
    | { tools?: { function: { name: string } }[] }
    | undefined;
  return (body?.tools ?? []).map((t) => t.function.name);
};

test("任务会话：不进普通会话列表，带任务 id；普通会话照旧", async () => {
  boot();
  const task = await pool.create({ taskId: "t1" });
  const plain = await pool.create();
  expect(pool.taskIdOf(task.id)).toBe("t1");
  expect(pool.isListed(task.id)).toBe(false);
  expect(pool.taskIdOf(plain.id)).toBeNull();
  expect(pool.isListed(plain.id)).toBe(true);
});

test("任务 id 落进索引：重启后（从索引读）仍然是任务会话", async () => {
  boot();
  const task = await pool.create({ taskId: "t1" });
  await run(task.id, "hi");
  expect(data.store.get(task.id)?.taskId).toBe("t1");
  // 内存里没有这个条目时读索引行
  expect(pool.taskIdOf("unknown")).toBeNull();
});

test("任务会话没有 ask_user 与 switch_directory，普通会话有 ask_user", async () => {
  boot();
  const task = await pool.create({ taskId: "t1" });
  await run(task.id, "hi");
  expect(toolNames()).not.toContain("ask_user");
  expect(toolNames()).not.toContain("switch_directory");
  expect(toolNames()).toContain("call_tool");
  const plain = await pool.create();
  await run(plain.id, "hi");
  expect(toolNames()).toContain("ask_user");
});

test("任务会话没有 switch_mode（会话带着模式预设也一样）；普通会话有", async () => {
  boot();
  const task = await pool.create({ taskId: "t1", modePresetIds: ["m-ro"] });
  await run(task.id, "hi");
  expect(toolNames()).not.toContain("switch_mode");
  const plain = await pool.create({ modePresetIds: ["m-ro"] });
  await run(plain.id, "hi");
  expect(toolNames()).toContain("switch_mode");
});

test("任务会话的一轮结束不走设备推送、不标未读；普通会话照常", async () => {
  boot();
  const ended: string[] = [];
  pool.attachTurnEnded((id) => ended.push(id));
  const task = await pool.create({ taskId: "t1" });
  const plain = await pool.create();
  await run(task.id, "hi");
  expect(ended).toEqual([]);
  await run(plain.id, "hi");
  expect(ended).toEqual([plain.id]);
});

test("一轮结束报给调度器的钩子（任务会话与普通会话都报，由它按 id 认）", async () => {
  boot();
  const seen: { id: string; text: string }[] = [];
  pool.attachTasks({ runEnded: (id, o) => seen.push({ id, text: o.text }) });
  const task = await pool.create({ taskId: "t1" });
  await run(task.id, "hi");
  expect(seen).toEqual([{ id: task.id, text: "done" }]);
});

test("提示词发不出去（没有运行开始）：同样报给钩子，带错误", async () => {
  boot(
    (f) =>
      (async (o) => {
        const session = await f(o);
        session.prompt = async () => {
          throw new Error("boom");
        };
        return session;
      }) as typeof f,
  );
  const seen: { id: string; error: string | undefined }[] = [];
  pool.attachTasks({ runEnded: (id, o) => seen.push({ id, error: o.error }) });
  const task = await pool.create({ taskId: "t1" });
  pool.get(task.id)?.send("hi");
  await waitFor(() => seen.length > 0, "钩子被调用");
  expect(seen).toEqual([{ id: task.id, error: "boom" }]);
});

test("用户发话转正：清掉任务 id（内存与索引），出现在列表里，之后的一轮结束走推送", async () => {
  boot();
  const ended: string[] = [];
  pool.attachTurnEnded((id) => ended.push(id));
  const task = await pool.create({ taskId: "t1" });
  await run(task.id, "from the scheduler");
  expect(pool.isListed(task.id)).toBe(false);
  // Server 自己发的消息（entry.send）不转正；用户经 sendUserMessage 发的才转正
  await pool.sendUserMessage(task.id, "hello", []);
  expect(pool.taskIdOf(task.id)).toBeNull();
  expect(data.store.get(task.id)?.taskId).toBeNull();
  expect(pool.isListed(task.id)).toBe(true);
  await waitFor(() => ended.includes(task.id), "转正后的推送", 10_000);
});

test("isSettled：没在跑、没排队才算做完；会话不在池里算做完", async () => {
  boot();
  const task = await pool.create({ taskId: "t1" });
  expect(pool.isSettled(task.id)).toBe(true);
  expect(pool.isSettled("gone")).toBe(true);
  stub.mode.delayMs = 300;
  try {
    pool.get(task.id)?.send("slow");
    expect(pool.isSettled(task.id)).toBe(false);
    await waitFor(() => pool.isSettled(task.id), "做完", 10_000);
  } finally {
    stub.mode.delayMs = 0;
  }
});

const notice = {
  taskId: "t1",
  taskName: "nightly",
  dueAt: "2026-03-01T00:01:00.000Z",
  prompt: "check the build",
};

test("wake：往会话注入定时消息并触发一轮，模型收到任务名与提示词", async () => {
  boot();
  const plain = await pool.create();
  const entry = pool.get(plain.id);
  const c = collector();
  entry?.subscribe(c);
  const ok = await pool.wake(
    plain.id,
    'Scheduled task "nightly": check the build',
    notice,
  );
  expect(ok).toBe(true);
  await waitFor(() => c.types().includes("run.ended"), "run.ended", 10_000);
  expect(JSON.stringify(stub.requests.at(-1)?.body)).toContain(
    'Scheduled task \\"nightly\\"',
  );
});

test("wake 不触发一轮（triggerTurn 为 false）：消息进历史，模型没收到请求", async () => {
  boot();
  const plain = await pool.create();
  const frames = collector();
  pool.get(plain.id)?.subscribe(frames);
  const ok = await pool.wake(
    plain.id,
    'Scheduled task "weather": sunny',
    {
      ...notice,
      prompt: "",
      delivery: {
        output: "sunny",
        truncated: false,
        logPath: null,
        wake: false,
      },
    },
    false,
  );
  expect(ok).toBe(true);
  await waitFor(() => frames.types().includes("notice"), "交付的消息", 10_000);
  expect(frames.frames.find((f) => f.type === "notice")?.data).toMatchObject({
    kind: "schedule",
    schedule: { delivery: { output: "sunny" } },
  });
  // 没有新起一轮：桩模型没收到请求，也没有 run.ended
  expect(stub.requests).toHaveLength(0);
  expect(frames.types()).not.toContain("run.ended");
});

test("isAlive：刚建好还没有会话文件的会话也算（新会话第一轮就要能给自己设闹钟），不存在与已归档不算", async () => {
  boot();
  const fresh = await pool.create();
  expect(data.store.get(fresh.id)).toBeUndefined();
  expect(pool.isAlive(fresh.id)).toBe(true);
  expect(pool.isAlive("00000000-0000-7000-8000-000000000000")).toBe(false);
  await run(fresh.id, "hi");
  data.store.setLifecycle(fresh.id, "archived");
  expect(pool.isAlive(fresh.id)).toBe(false);
});

test("wake：会话不存在或已归档返回 false，不触发模型", async () => {
  boot();
  const plain = await pool.create();
  expect(
    await pool.wake("00000000-0000-7000-8000-000000000000", "x", notice),
  ).toBe(false);
  await run(plain.id, "hi"); // 有了会话文件才有索引行
  stub.requests.length = 0;
  data.store.setLifecycle(plain.id, "archived");
  expect(await pool.wake(plain.id, "x", notice)).toBe(false);
  expect(stub.requests).toHaveLength(0);
});
