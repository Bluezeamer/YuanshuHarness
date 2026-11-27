// 调度器：单个定时器、重叠与并发、错过、连续失败与一次性任务（schedule.md §3）。
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { HttpError } from "../lib/http-error.js";
import { type Db, openDatabase } from "../store/db.js";
import { TaskStore } from "../store/tasks.js";
import {
  PauseTask,
  type RunContext,
  type RunResult,
  type SchedulerDeps,
  TaskScheduler,
} from "./scheduler.js";
import { scriptTask, wakeTask } from "./testkit.js";

const T0 = new Date("2026-03-01T00:00:30.000Z");
const ok: RunResult = { status: "succeeded", summary: "ok" };

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const setup = (deps: Partial<SchedulerDeps> = {}) => {
  const db: Db = openDatabase(makeTmpDir("yuanshu-sched-"));
  const tasks = new TaskStore(db);
  const ran: RunContext[] = [];
  // 每次运行取队首的结局；队列空了就成功。函数形式的结局可以挂起运行
  const outcomes: Array<RunResult | ((ctx: RunContext) => Promise<RunResult>)> =
    [];
  const runner = async (ctx: RunContext): Promise<RunResult> => {
    ran.push(ctx);
    const next = outcomes.shift() ?? ok;
    return typeof next === "function" ? next(ctx) : next;
  };
  const scheduler = new TaskScheduler({
    tasks,
    runners: { script: runner, session: runner, wake: runner },
    ...deps,
  });
  return { tasks, scheduler, ran, outcomes };
};

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const hang = () => {
  let release!: (r: RunResult) => void;
  const run = () => new Promise<RunResult>((resolve) => (release = resolve));
  return { run, release: (r: RunResult = ok) => release(r) };
};

test("到点触发一次运行，记录成功并推进 next_at", async () => {
  const { tasks, scheduler, ran } = setup();
  const t = tasks.create(scriptTask("a"));
  scheduler.start();
  await tick(29_999);
  expect(ran).toHaveLength(0);
  await tick(1);
  await scheduler.whenIdle();

  expect(ran).toHaveLength(1);
  const [run] = tasks.listRuns(t.id);
  expect(run).toMatchObject({
    trigger: "schedule",
    dueAt: "2026-03-01T00:01:00.000Z",
    status: "succeeded",
    summary: "ok",
  });
  expect(run?.endedAt).not.toBeNull();
  expect(tasks.get(t.id)).toMatchObject({
    nextAt: "2026-03-01T00:02:00.000Z",
    lastRunAt: "2026-03-01T00:01:00.000Z",
    failures: 0,
  });
  scheduler.stop();
});

test("运行结果里的会话、退出码与日志写进记录", async () => {
  const { tasks, scheduler, outcomes } = setup();
  const t = tasks.create(scriptTask("a"));
  outcomes.push({
    status: "failed",
    summary: "boom",
    exitCode: 2,
    logPath: "/x/y.log",
    sessionId: "s1",
    denials: [{ tool: "bash", summary: "rm", reason: "no", appeal: "none" }],
  });
  scheduler.start();
  await tick(30_000);
  await scheduler.whenIdle();
  expect(tasks.listRuns(t.id)[0]).toMatchObject({
    status: "failed",
    exitCode: 2,
    logPath: "/x/y.log",
    sessionId: "s1",
    denials: [{ tool: "bash", summary: "rm", reason: "no", appeal: "none" }],
  });
  scheduler.stop();
});

test("同一任务上一次还在跑：这一次记 skipped，next_at 照常推进", async () => {
  const { tasks, scheduler, outcomes } = setup();
  const t = tasks.create(scriptTask("a"));
  const h = hang();
  outcomes.push(h.run);
  scheduler.start();
  await tick(30_000);
  await tick(60_000);

  const skipped = tasks.listRuns(t.id).find((r) => r.status === "skipped");
  expect(skipped?.summary).toMatch(/previous run/);
  expect(tasks.get(t.id)?.nextAt).toBe("2026-03-01T00:03:00.000Z");
  h.release();
  await scheduler.whenIdle();
  scheduler.stop();
});

test("同类并发满了：超出的记 skipped，不排队", async () => {
  const { tasks, scheduler, outcomes, ran } = setup({ limits: { script: 1 } });
  const a = tasks.create(scriptTask("a"));
  const b = tasks.create(scriptTask("b"));
  const h = hang();
  outcomes.push(h.run);
  scheduler.start();
  await tick(30_000);

  expect(ran).toHaveLength(1);
  const runs = [...tasks.listRuns(a.id), ...tasks.listRuns(b.id)];
  expect(runs.filter((r) => r.status === "skipped")).toHaveLength(1);
  expect(runs.find((r) => r.status === "skipped")?.summary).toMatch(/too many/);
  h.release();
  await scheduler.whenIdle();
  scheduler.stop();
});

test("唤醒类任务不受并发上限约束", async () => {
  const { tasks, scheduler, ran } = setup({
    limits: { script: 1, session: 1 },
  });
  tasks.create(wakeTask("a"));
  tasks.create(wakeTask("b"));
  scheduler.start();
  await tick(30_000);
  await scheduler.whenIdle();
  expect(ran).toHaveLength(2);
  scheduler.stop();
});

test("连续 3 次 failed 暂停任务；成功清零，手动运行不计入；回调拿到的是已暂停的任务", async () => {
  const onRun = vi.fn();
  const { tasks, scheduler, outcomes } = setup({ onRun });
  const t = tasks.create(scriptTask("a"));
  const fail: RunResult = { status: "failed", summary: "x" };
  outcomes.push(fail, fail, ok, fail, fail, fail);
  scheduler.start();
  for (let i = 0; i < 2; i++) {
    await tick(i === 0 ? 30_000 : 60_000);
    await scheduler.whenIdle();
  }
  expect(tasks.get(t.id)?.failures).toBe(2);

  outcomes.unshift(fail);
  await scheduler.runNow(t.id);
  await scheduler.whenIdle();
  expect(tasks.get(t.id)?.failures).toBe(2); // 手动失败不计入

  await tick(60_000); // 成功，清零
  await scheduler.whenIdle();
  expect(tasks.get(t.id)?.failures).toBe(0);
  for (let i = 0; i < 3; i++) {
    await tick(60_000);
    await scheduler.whenIdle();
  }
  expect(tasks.get(t.id)).toMatchObject({
    enabled: false,
    pausedReason: "failures",
    failures: 3,
    nextAt: null,
  });
  expect(onRun.mock.calls.at(-1)?.[0]).toMatchObject({
    enabled: false,
    pausedReason: "failures",
  });
  scheduler.stop();
});

test("timeout 计入连续失败，interrupted 与 skipped 不计", async () => {
  const { tasks, scheduler, outcomes } = setup();
  const t = tasks.create(scriptTask("a"));
  outcomes.push(
    { status: "timeout", summary: "" },
    { status: "interrupted", summary: "" },
  );
  scheduler.start();
  await tick(30_000);
  await scheduler.whenIdle();
  expect(tasks.get(t.id)?.failures).toBe(1);
  await tick(60_000);
  await scheduler.whenIdle();
  expect(tasks.get(t.id)?.failures).toBe(1);
  scheduler.stop();
});

test("立即运行：trigger 为 manual，不动 next_at；正在运行时拒绝", async () => {
  const { tasks, scheduler, outcomes } = setup();
  const t = tasks.create(scriptTask("a"));
  const h = hang();
  outcomes.push(h.run);
  scheduler.start();
  const run = await scheduler.runNow(t.id);
  expect(run).toMatchObject({ trigger: "manual", status: "running" });
  await expect(scheduler.runNow(t.id)).rejects.toMatchObject({
    code: "task_running",
    status: 409,
  });
  await expect(scheduler.runNow("nope")).rejects.toBeInstanceOf(HttpError);
  h.release();
  await scheduler.whenIdle();
  expect(tasks.getRun(run.id)?.status).toBe("succeeded");
  expect(tasks.get(t.id)?.nextAt).toBe("2026-03-01T00:01:00.000Z");
  scheduler.stop();
});

test("一次性任务跑完后暂停为 completed", async () => {
  const { tasks, scheduler } = setup();
  const at = "2026-03-01T00:01:00.000Z";
  const t = tasks.create(
    scriptTask("a", { schedule: { at }, nextAt: at, catchUp: "once" }),
  );
  scheduler.start();
  await tick(30_000);
  await scheduler.whenIdle();
  expect(tasks.get(t.id)).toMatchObject({
    enabled: false,
    pausedReason: "completed",
    nextAt: null,
  });
  scheduler.stop();
});

test("一次性任务撞上并发上限：稍后重试而不是丢掉", async () => {
  const { tasks, scheduler, outcomes, ran } = setup({ limits: { script: 1 } });
  // busy 的 next_at 早一点，保证它先占住唯一的名额
  tasks.create(scriptTask("busy", { nextAt: "2026-03-01T00:00:50.000Z" }));
  const at = "2026-03-01T00:01:00.000Z";
  const once = tasks.create(
    scriptTask("once", { schedule: { at }, nextAt: at }),
  );
  const h = hang();
  outcomes.push(h.run);
  scheduler.start();
  await tick(30_000);
  expect(tasks.listRuns(once.id)).toHaveLength(0);
  expect(tasks.get(once.id)?.nextAt).not.toBeNull();
  h.release();
  await tick(60_000);
  await scheduler.whenIdle();
  expect(ran.some((c) => c.task.id === once.id)).toBe(true);
  scheduler.stop();
});

test("运行器抛 PauseTask：记 failed 并按原因暂停，回调拿到已暂停的任务", async () => {
  const onRun = vi.fn();
  const { tasks, scheduler, outcomes } = setup({ onRun });
  const t = tasks.create(wakeTask("a"));
  outcomes.push(async () => {
    throw new PauseTask("target-gone", "gone");
  });
  scheduler.start();
  await tick(30_000);
  await scheduler.whenIdle();
  expect(tasks.listRuns(t.id)[0]).toMatchObject({
    status: "failed",
    summary: "gone",
  });
  expect(tasks.get(t.id)).toMatchObject({
    enabled: false,
    pausedReason: "target-gone",
  });
  expect(onRun).toHaveBeenCalledTimes(1);
  expect(onRun.mock.calls[0]?.[0]).toMatchObject({
    pausedReason: "target-gone",
  });
  scheduler.stop();
});

test("启动：上次没跑完的记 interrupted，停机错过的记一条 missed 写明次数", async () => {
  vi.setSystemTime(new Date("2026-03-01T00:10:30.000Z"));
  const { tasks, scheduler, ran } = setup();
  const t = tasks.create(scriptTask("a"));
  const stale = tasks.addRun({
    taskId: t.id,
    trigger: "schedule",
    dueAt: "2026-03-01T00:00:00.000Z",
    startedAt: "2026-03-01T00:00:00.000Z",
    endedAt: null,
    status: "running",
    sessionId: null,
    exitCode: null,
    logPath: null,
    summary: "",
    denials: [],
  });
  scheduler.start();
  await scheduler.whenIdle();

  expect(tasks.getRun(stale.id)?.status).toBe("interrupted");
  const missed = tasks.listRuns(t.id).filter((r) => r.status === "missed");
  expect(missed).toHaveLength(1);
  expect(missed[0]?.summary).toMatch(/missed 10 scheduled runs/);
  expect(tasks.get(t.id)?.nextAt).toBe("2026-03-01T00:11:00.000Z");
  expect(ran).toHaveLength(0);
  scheduler.stop();
});

test("catch_up=once：错过之后补跑一次，trigger 为 catch_up", async () => {
  vi.setSystemTime(new Date("2026-03-01T00:10:30.000Z"));
  const { tasks, scheduler, ran } = setup();
  const t = tasks.create(scriptTask("a", { catchUp: "once" }));
  scheduler.start();
  await scheduler.whenIdle();
  expect(ran).toHaveLength(1);
  expect(
    tasks
      .listRuns(t.id)
      .map((r) => r.trigger)
      .sort(),
  ).toEqual(["catch_up", "schedule"]);
  scheduler.stop();
});

test("启动时错过的一次性任务：不补跑就直接 completed", async () => {
  vi.setSystemTime(new Date("2026-03-01T00:10:30.000Z"));
  const { tasks, scheduler, ran } = setup();
  const at = "2026-03-01T00:01:00.000Z";
  const t = tasks.create(
    scriptTask("a", { schedule: { at }, nextAt: at, catchUp: "none" }),
  );
  scheduler.start();
  await scheduler.whenIdle();
  expect(ran).toHaveLength(0);
  expect(tasks.listRuns(t.id)[0]?.status).toBe("missed");
  expect(tasks.get(t.id)).toMatchObject({
    enabled: false,
    pausedReason: "completed",
  });
  scheduler.stop();
});

test("停止：运行被中止，结果不写库，记录留给下次启动标 interrupted", async () => {
  const { tasks, scheduler, outcomes } = setup();
  const t = tasks.create(scriptTask("a"));
  let aborted = false;
  outcomes.push(
    (ctx) =>
      new Promise<RunResult>((resolve) =>
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ status: "interrupted", summary: "stopped" });
        }),
      ),
  );
  scheduler.start();
  await tick(30_000);
  scheduler.stop();
  await scheduler.whenIdle();
  expect(aborted).toBe(true);
  expect(tasks.listRuns(t.id)[0]?.status).toBe("running");
  // 停止后不再触发
  await tick(120_000);
  expect(tasks.listRuns(t.id)).toHaveLength(1);
});

test("运行期间任务被删除：收尾不抛错，也不再回调", async () => {
  const onRun = vi.fn();
  const { tasks, scheduler, outcomes } = setup({ onRun });
  const t = tasks.create(scriptTask("a"));
  const h = hang();
  outcomes.push(h.run);
  scheduler.start();
  await tick(30_000);
  tasks.remove(t.id);
  h.release();
  await scheduler.whenIdle();
  expect(onRun).not.toHaveBeenCalled();
  scheduler.stop();
});

test("回调抛错只记警告，不影响后续调度", async () => {
  const warn = vi.fn();
  const onRun = vi.fn(() => {
    throw new Error("push failed");
  });
  const { tasks, scheduler, ran } = setup({ onRun, warn });
  tasks.create(scriptTask("a"));
  scheduler.start();
  await tick(30_000);
  await tick(60_000);
  await scheduler.whenIdle();
  expect(ran).toHaveLength(2);
  expect(warn).toHaveBeenCalledTimes(2);
  scheduler.stop();
});

test("任务变动后 poke 重排定时器", async () => {
  const { tasks, scheduler, ran } = setup();
  scheduler.start();
  tasks.create(scriptTask("late"));
  await tick(60_000);
  expect(ran).toHaveLength(0);
  scheduler.poke();
  await tick(0);
  await scheduler.whenIdle();
  expect(ran).toHaveLength(1);
  scheduler.stop();
});
