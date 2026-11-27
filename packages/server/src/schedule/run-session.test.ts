// session 运行器：新建任务会话、发提示词、等会话做完；超时中止；工作区没了就暂停任务。
import { afterEach, expect, test, vi } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { DenialLog } from "../permission/scheduled.js";
import { openDatabase } from "../store/db.js";
import { TaskStore } from "../store/tasks.js";
import {
  runTitle,
  SessionRunner,
  type SessionRunnerDeps,
} from "./run-session.js";
import { PauseTask } from "./scheduler.js";
import { runContext, sessionTask } from "./testkit.js";

afterEach(() => {
  vi.useRealTimers();
});

const setup = (
  settled: () => boolean = () => true,
  workspaceExists = () => true,
) => {
  const store = new TaskStore(openDatabase(makeTmpDir("yuanshu-run-session-")));
  const entry = { send: vi.fn(), stop: vi.fn(async () => {}) };
  const pool = {
    create: vi.fn(async () => ({ id: "sess-1" })),
    get: vi.fn(() => entry),
    rename: vi.fn(async () => null),
    isSettled: vi.fn(() => settled()),
  };
  const denials = new DenialLog();
  const runner = new SessionRunner({
    pool: pool as unknown as SessionRunnerDeps["pool"],
    workspaceExists,
    denials,
  });
  return { store, entry, pool, runner, denials };
};

// 等运行器把提示词发出去（之后它才在等结局）
const started = (entry: { send: unknown }) =>
  vi.waitFor(() => expect(entry.send).toHaveBeenCalled());

test("新建带 task_id 的会话，标题是「任务名 · 时间」，提示词作为用户消息发出；做完记成功与最后一条助手消息", async () => {
  const { store, entry, pool, runner } = setup();
  const ctx = runContext(
    store,
    sessionTask(
      "daily",
      { workspaceId: "w1" },
      { prompt: "summarize", modePresetIds: ["m1"], promptPresetId: "p1" },
    ),
  );
  const done = runner.run(ctx);
  await started(entry);

  expect(pool.create).toHaveBeenCalledWith({
    workspaceId: "w1",
    config: ctx.task.spec.config,
    promptPresetId: "p1",
    modePresetIds: ["m1"],
    taskId: ctx.task.id,
  });
  expect(pool.rename).toHaveBeenCalledWith(
    "sess-1",
    "daily · 2026-03-01 00:01",
  );
  expect(entry.send).toHaveBeenCalledWith("summarize");
  expect(ctx.patches).toEqual([{ sessionId: "sess-1" }]);

  runner.runEnded("sess-1", {
    aborted: false,
    error: undefined,
    text: "all done",
  });
  await expect(done).resolves.toEqual({
    status: "succeeded",
    sessionId: "sess-1",
    summary: "all done",
    denials: [],
  });
});

test("没配工作区与预设就不传这些字段", async () => {
  const { store, entry, pool, runner } = setup();
  const done = runner.run(runContext(store, sessionTask("a")));
  await started(entry);
  expect(pool.create).toHaveBeenCalledWith(
    expect.not.objectContaining({ workspaceId: expect.anything() }),
  );
  expect(pool.create).toHaveBeenCalledWith(
    expect.not.objectContaining({ promptPresetId: expect.anything() }),
  );
  runner.runEnded("sess-1", { aborted: false, error: undefined, text: "" });
  await done;
});

test("一轮结束但会话还有后台任务在等：继续等，下一轮结束再判", async () => {
  let settled = false;
  const { store, entry, runner } = setup(() => settled);
  const done = runner.run(runContext(store, sessionTask("a")));
  await started(entry);

  runner.runEnded("sess-1", {
    aborted: false,
    error: undefined,
    text: "waiting",
  });
  await new Promise((r) => setImmediate(r));
  let finished = false;
  void done.then(() => {
    finished = true;
  });
  await new Promise((r) => setImmediate(r));
  expect(finished).toBe(false);

  settled = true;
  runner.runEnded("sess-1", {
    aborted: false,
    error: undefined,
    text: "finally",
  });
  await expect(done).resolves.toMatchObject({
    status: "succeeded",
    summary: "finally",
  });
});

test("最后一轮出错记 failed，被中止记 interrupted；别的会话的结束不相干", async () => {
  const failed = setup();
  const a = failed.runner.run(runContext(failed.store, sessionTask("a")));
  await started(failed.entry);
  failed.runner.runEnded("other", {
    aborted: false,
    error: undefined,
    text: "x",
  });
  failed.runner.runEnded("sess-1", {
    aborted: false,
    error: "429 rate limited",
    text: "",
  });
  await expect(a).resolves.toMatchObject({
    status: "failed",
    summary: "429 rate limited",
  });

  const stopped = setup();
  const b = stopped.runner.run(runContext(stopped.store, sessionTask("a")));
  await started(stopped.entry);
  stopped.runner.runEnded("sess-1", {
    aborted: true,
    error: undefined,
    text: "",
  });
  await expect(b).resolves.toMatchObject({ status: "interrupted" });
});

test("超过 max_minutes：停掉会话记 timeout", async () => {
  vi.useFakeTimers();
  const { store, entry, runner } = setup(() => false);
  const done = runner.run(
    runContext(store, sessionTask("a", {}, { maxMinutes: 5 })),
  );
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(entry.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  await expect(done).resolves.toMatchObject({
    status: "timeout",
    sessionId: "sess-1",
    summary: expect.stringContaining("5 minutes"),
  });
  expect(entry.stop).toHaveBeenCalledTimes(1);
});

test("调度器停止：不停会话，记 interrupted", async () => {
  const ac = new AbortController();
  const { store, entry, runner } = setup();
  const done = runner.run(runContext(store, sessionTask("a"), ac.signal));
  await started(entry);
  ac.abort();
  await expect(done).resolves.toMatchObject({ status: "interrupted" });
  expect(entry.stop).not.toHaveBeenCalled();
});

test("任务的工作区没了：不建会话，抛 PauseTask(workspace-gone)", async () => {
  const { store, pool, runner } = setup(
    () => true,
    () => false,
  );
  const run = runner.run(
    runContext(store, sessionTask("a", { workspaceId: "w-gone" })),
  );
  await expect(run).rejects.toMatchObject({
    constructor: PauseTask,
    reason: "workspace-gone",
  });
  expect(pool.create).not.toHaveBeenCalled();
});

test("标题的时间按任务的时区；一次性任务按 Server 的", () => {
  const cron = (timezone: string) =>
    ({
      name: "daily",
      schedule: { cron: "0 9 * * *", timezone },
    }) as Parameters<typeof runTitle>[0];
  expect(runTitle(cron("Asia/Shanghai"), "2026-03-01T01:00:00.000Z")).toBe(
    "daily · 2026-03-01 09:00",
  );
  expect(runTitle(cron("UTC"), "2026-03-01T01:00:00.000Z")).toBe(
    "daily · 2026-03-01 01:00",
  );
});

test("运行里被拒的动作随结果写进记录，账随之清空", async () => {
  const { store, entry, runner, denials } = setup();
  const done = runner.run(runContext(store, sessionTask("a")));
  await started(entry);
  denials
    .forSession("sess-1")
    .refused({ tool: "bash", summary: "rm -rf x", reason: "needs a person" });
  runner.runEnded("sess-1", { aborted: false, error: undefined, text: "done" });
  await expect(done).resolves.toMatchObject({
    status: "succeeded",
    denials: [
      {
        tool: "bash",
        summary: "rm -rf x",
        reason: "needs a person",
        appeal: "none",
      },
    ],
  });
  expect(denials.take("sess-1")).toEqual([]);
});
